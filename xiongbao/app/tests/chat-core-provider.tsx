import {
  CopilotKitContext as ChatRuntimeContext,
  type CopilotKitContextValue as ChatRuntimeValue,
} from "@copilotkit/react-core/v2/context";
import type { ReactNode } from "react";

/** Draws `children` with `core` for the core of the page's chat; a test gives the parts it uses. */
export function ChatCoreProvider({
  core,
  children,
}: {
  core: object;
  children: ReactNode;
}) {
  return (
    <ChatRuntimeContext.Provider
      value={{ copilotkit: core } as unknown as ChatRuntimeValue}
    >
      {children}
    </ChatRuntimeContext.Provider>
  );
}
