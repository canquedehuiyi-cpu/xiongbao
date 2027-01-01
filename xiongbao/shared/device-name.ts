/** As much of a computer's name as goes into a sentence: more, and the card is about the name. */
const NAME_LENGTH = 30;

/**
 * A computer's name as one short piece of a sentence. A name may be 120 characters long and hold line
 * breaks, and it is written into the one line of a WeChat or Feishu card that says what is asked.
 */
function shownName(name: string): string {
  const line = name.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  const characters = [...line];
  return characters.length > NAME_LENGTH
    ? `${characters
        .slice(0, NAME_LENGTH - 1)
        .join("")
        .trimEnd()}…`
    : line;
}

/**
 * What a person's computer is called where they are told which one something is about: 「办公室」, and
 * with the end of its number when another of theirs reads the same, as the Devices page tells them
 * apart: 「办公室」（尾号 4f9a21）. Undefined for a machine that is not on the list.
 */
export function computerCalled(
  deviceId: string,
  list: readonly { deviceId: string; name: string }[],
): string | undefined {
  const device = list.find((each) => each.deviceId === deviceId);
  if (!device) return undefined;
  const name = shownName(device.name);
  const namesake = list.some(
    (other) => other !== device && shownName(other.name) === name,
  );
  return namesake || !name
    ? `「${name || "未命名"}」（尾号 ${deviceId.slice(-6)}）`
    : `「${name}」`;
}
