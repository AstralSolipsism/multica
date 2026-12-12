import { useCallback, useState } from "react";

/** Controller-level nonce; only an accepted send still in view may bump it. */
export function useChatResumeFollow() {
  const [resumeFollowNonce, setResumeFollowNonce] = useState(0);
  const resumeFollow = useCallback((stillOnSourceSession: boolean) => {
    if (stillOnSourceSession) setResumeFollowNonce((n) => n + 1);
  }, []);
  return { resumeFollowNonce, resumeFollow };
}
