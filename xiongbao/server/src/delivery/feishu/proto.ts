/**
 * 飞书长连接 `pbbp2.Frame` 轻量 Protobuf 编解码器（零第三方依赖）。
 *
 * 严格遵循飞书开放平台官方长连接协议定义（`pbbp2.proto`）：
 * ```protobuf
 * message Header {
 *   string key = 1;
 *   string value = 2;
 * }
 * message Frame {
 *   uint64 SeqID = 1;
 *   uint64 LogID = 2;
 *   int32 service = 3;
 *   int32 method = 4;            // 0 = CONTROL, 1 = DATA
 *   repeated Header headers = 5;
 *   string payload_encoding = 6;
 *   string payload_type = 7;
 *   bytes payload = 8;
 *   string LogIDNew = 9;
 * }
 * ```
 */

export const FEISHU_FRAME_CONTROL = 0;
export const FEISHU_FRAME_DATA = 1;

export type FeishuFrameHeader = {
  key: string;
  value: string;
};

export type FeishuFrame = {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuFrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeVarint(value: bigint): number[] {
  let remaining = BigInt.asUintN(64, value);
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0n);
  return bytes;
}

function encodeTag(fieldNumber: number, wireType: number): number[] {
  return encodeVarint(BigInt((fieldNumber << 3) | wireType));
}

function encodeBytesField(fieldNumber: number, data: Uint8Array): number[] {
  return [
    ...encodeTag(fieldNumber, 2),
    ...encodeVarint(BigInt(data.length)),
    ...data,
  ];
}

function encodeStringField(fieldNumber: number, text: string): number[] {
  return encodeBytesField(fieldNumber, encoder.encode(text));
}

function encodeHeader(header: FeishuFrameHeader): Uint8Array {
  const out: number[] = [];
  if (header.key.length > 0) out.push(...encodeStringField(1, header.key));
  if (header.value.length > 0) out.push(...encodeStringField(2, header.value));
  return Uint8Array.from(out);
}

export function encodeFeishuFrame(frame: FeishuFrame): Uint8Array {
  const out: number[] = [];
  if (frame.seqId !== 0n) {
    out.push(...encodeTag(1, 0), ...encodeVarint(frame.seqId));
  }
  if (frame.logId !== 0n) {
    out.push(...encodeTag(2, 0), ...encodeVarint(frame.logId));
  }
  if (frame.service !== 0) {
    out.push(
      ...encodeTag(3, 0),
      ...encodeVarint(BigInt.asUintN(64, BigInt(frame.service | 0))),
    );
  }
  if (frame.method !== 0) {
    out.push(
      ...encodeTag(4, 0),
      ...encodeVarint(BigInt.asUintN(64, BigInt(frame.method | 0))),
    );
  }
  for (const header of frame.headers) {
    out.push(...encodeBytesField(5, encodeHeader(header)));
  }
  if (frame.payloadEncoding) {
    out.push(...encodeStringField(6, frame.payloadEncoding));
  }
  if (frame.payloadType) {
    out.push(...encodeStringField(7, frame.payloadType));
  }
  if (frame.payload && frame.payload.length > 0) {
    out.push(...encodeBytesField(8, frame.payload));
  }
  if (frame.logIdNew) {
    out.push(...encodeStringField(9, frame.logIdNew));
  }
  return Uint8Array.from(out);
}

function readVarint(
  buffer: Uint8Array,
  offset: number,
  end: number,
): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let cursor = offset;
  for (let count = 0; count < 10; count++) {
    if (cursor >= end) {
      throw new Error("Truncated protobuf varint");
    }
    const byte = buffer[cursor];
    if (byte === undefined) {
      throw new Error("Truncated protobuf varint");
    }
    cursor += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, next: cursor };
    }
    shift += 7n;
  }
  throw new Error("Malformed protobuf varint");
}

function skipWireValue(
  buffer: Uint8Array,
  offset: number,
  end: number,
  wireType: number,
): number {
  switch (wireType) {
    case 0:
      return readVarint(buffer, offset, end).next;
    case 1:
      if (offset + 8 > end) throw new Error("Truncated 64-bit field");
      return offset + 8;
    case 2: {
      const len = readVarint(buffer, offset, end);
      const size = Number(len.value);
      if (!Number.isSafeInteger(size) || size < 0 || len.next + size > end) {
        throw new Error("Truncated length-delimited field");
      }
      return len.next + size;
    }
    case 5:
      if (offset + 4 > end) throw new Error("Truncated 32-bit field");
      return offset + 4;
    default:
      throw new Error(`Unsupported protobuf wire type ${wireType}`);
  }
}

function decodeHeader(
  buffer: Uint8Array,
  start: number,
  end: number,
): FeishuFrameHeader {
  let cursor = start;
  let key = "";
  let value = "";
  while (cursor < end) {
    const tag = readVarint(buffer, cursor, end);
    cursor = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 2 && (fieldNumber === 1 || fieldNumber === 2)) {
      const len = readVarint(buffer, cursor, end);
      const size = Number(len.value);
      if (!Number.isSafeInteger(size) || size < 0 || len.next + size > end) {
        throw new Error("Truncated protobuf header string");
      }
      const text = decoder.decode(buffer.subarray(len.next, len.next + size));
      if (fieldNumber === 1) key = text;
      else value = text;
      cursor = len.next + size;
    } else {
      cursor = skipWireValue(buffer, cursor, end, wireType);
    }
  }
  return { key, value };
}

export function decodeFeishuFrame(input: Uint8Array): FeishuFrame {
  const frame: FeishuFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  let cursor = 0;
  const end = input.length;
  while (cursor < end) {
    const tag = readVarint(input, cursor, end);
    cursor = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 0 && fieldNumber >= 1 && fieldNumber <= 4) {
      const val = readVarint(input, cursor, end);
      cursor = val.next;
      if (fieldNumber === 1) frame.seqId = val.value;
      else if (fieldNumber === 2) frame.logId = val.value;
      else if (fieldNumber === 3)
        frame.service = Number(BigInt.asIntN(32, val.value));
      else if (fieldNumber === 4)
        frame.method = Number(BigInt.asIntN(32, val.value));
      continue;
    }
    if (wireType === 2 && fieldNumber >= 5 && fieldNumber <= 9) {
      const len = readVarint(input, cursor, end);
      const size = Number(len.value);
      if (!Number.isSafeInteger(size) || size < 0 || len.next + size > end) {
        throw new Error("Truncated protobuf frame field");
      }
      const slice = input.subarray(len.next, len.next + size);
      cursor = len.next + size;
      if (fieldNumber === 5) {
        frame.headers.push(decodeHeader(input, len.next, cursor));
      } else if (fieldNumber === 6) {
        frame.payloadEncoding = decoder.decode(slice);
      } else if (fieldNumber === 7) {
        frame.payloadType = decoder.decode(slice);
      } else if (fieldNumber === 8) {
        frame.payload = Uint8Array.from(slice);
      } else if (fieldNumber === 9) {
        frame.logIdNew = decoder.decode(slice);
      }
      continue;
    }
    cursor = skipWireValue(input, cursor, end, wireType);
  }
  return frame;
}

export function getFrameHeader(
  frame: FeishuFrame,
  key: string,
): string | undefined {
  return frame.headers.find((header) => header.key === key)?.value;
}

export function makeControlPingFrame(service: number): FeishuFrame {
  return {
    seqId: 0n,
    logId: 0n,
    service,
    method: FEISHU_FRAME_CONTROL,
    headers: [{ key: "type", value: "ping" }],
  };
}

export function makeDataAckFrame(
  request: FeishuFrame,
  code: number,
  data?: Record<string, unknown>,
  bizRtMs?: number,
): FeishuFrame {
  const responseBody: Record<string, unknown> = { code };
  if (data !== undefined) {
    responseBody.data = Buffer.from(JSON.stringify(data), "utf8").toString(
      "base64",
    );
  }
  const headers = [...request.headers];
  if (bizRtMs !== undefined) {
    headers.push({
      key: "biz_rt",
      value: String(Math.max(0, Math.round(bizRtMs))),
    });
  }
  return {
    seqId: request.seqId,
    logId: request.logId,
    service: request.service,
    method: request.method,
    headers,
    ...(request.payloadEncoding
      ? { payloadEncoding: request.payloadEncoding }
      : {}),
    ...(request.payloadType ? { payloadType: request.payloadType } : {}),
    payload: encoder.encode(JSON.stringify(responseBody)),
    ...(request.logIdNew ? { logIdNew: request.logIdNew } : {}),
  };
}
