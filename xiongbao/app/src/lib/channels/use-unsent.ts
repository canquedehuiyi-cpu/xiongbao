import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  forgetUnsent,
  keepAsking,
  readyToResend,
  type Settled,
  type UnsentMessage,
  type UnsentPlace,
  unsentAt,
  watchUnsent,
} from "./unsent";

/**
 * 一段对话里没发出去的、说不准的那几条，给不排队的对话页用（群组）。单人对话有自己的排队，见
 * `components/channels/conversation-view.tsx`。
 *
 * 开着的时候接着问「收到没有」；`resend` 由本人按，问过确实该发才真的发，一次只发一条。
 */
export function useUnsent(
  place: UnsentPlace | null,
  {
    send,
    tell,
  }: {
    send: (message: UnsentMessage) => Promise<unknown>;
    tell: (settled: Settled) => void;
  },
) {
  const raw = useSyncExternalStore(watchUnsent, () =>
    JSON.stringify(place ? unsentAt(place) : []),
  );
  const kept = useMemo(() => JSON.parse(raw) as UnsentMessage[], [raw]);
  const latest = useRef({ send, tell });
  latest.current = { send, tell };

  useEffect(
    () =>
      place
        ? keepAsking(place, (settled) => latest.current.tell(settled))
        : undefined,
    [place],
  );

  const busy = useRef(false);
  const [resending, setResending] = useState(false);
  const resend = useCallback(
    async (id: string) => {
      if (!place || busy.current) return;
      busy.current = true;
      setResending(true);
      try {
        const message = await readyToResend(place, id, (settled) =>
          latest.current.tell(settled),
        );
        if (message) await latest.current.send(message);
      } finally {
        busy.current = false;
        setResending(false);
      }
    },
    [place],
  );
  const remove = useCallback(
    (id: string) => {
      if (place) forgetUnsent(place, id);
    },
    [place],
  );
  return { kept, resend, resending, remove };
}
