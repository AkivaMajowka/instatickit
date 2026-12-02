import type { MeResponse } from "@instatickit/shared";
import { createContext, useContext } from "react";

export type Session = {
  me: MeResponse;
  setMe: (me: MeResponse) => void;
  signOut: () => Promise<void>;
};

export const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession must be used inside a signed-in view");
  return session;
}
