import { callable, toaster } from "@decky/api";
import { useSyncExternalStore } from "react";

const start = callable<[string], void>("start_dictation");
const finish = callable<[string], { text: string }>("finish_dictation");
const cancel = callable<[string], void>("cancel_dictation");
const listeners = new Set<() => void>();
let draft = "";
export function setDraft(value: string) {
  draft = value;
  listeners.forEach(listener => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useDraft() {
  return useSyncExternalStore(subscribe, () => draft);
}

export function listenForDictation() {
  let controller: number | undefined;
  let hold: number | undefined;
  let expiry: number | undefined;
  let session: { id: string; ready: Promise<void> } | undefined;
  let border: HTMLDivElement | undefined;
  let released = false;
  const report = (error: unknown) => toaster.toast({ title: "Codex Remote dictation", body: String(error) });

  function clearIndicator() {
    border?.remove();
    border = undefined;
    window.clearTimeout(expiry);
  }

  function discard() {
    window.clearTimeout(hold);
    clearIndicator();
    const old = session;
    session = undefined;
    if (old) void old.ready.then(() => cancel(old.id)).catch(() => {});
  }

  function begin() {
    if (session) return;
    released = false;
    const id = crypto.randomUUID();
    const current = { id, ready: start(id) };
    session = current;
    void current.ready.then(() => {
      if (session !== current || released) return;
      border = document.createElement("div");
      border.setAttribute("aria-hidden", "true");
      border.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;box-shadow:inset 0 0 0 5px #2596ff";
      document.body.appendChild(border);
      expiry = window.setTimeout(discard, 19500);
    }).catch(error => {
      if (session === current) { discard(); report(error); }
    });
  }

  async function release() {
    window.clearTimeout(hold);
    if (released) return;
    released = true;
    clearIndicator();
    const current = session;
    if (!current) return;
    try {
      await current.ready;
      if (current !== session) return;
      const result = await finish(current.id);
      if (session === current && result.text) {
        setDraft(draft + (draft && !/\s$/.test(draft) ? " " : "") + result.text);
      }
    } catch (error) {
      if (session === current) report(error);
    } finally {
      if (session === current) session = undefined;
    }
  }

  if (typeof SteamClient === "undefined" || !SteamClient.Input?.RegisterForControllerStateChanges) {
    report("Steam controller input is unavailable.");
    return discard;
  }
  const subscription = SteamClient.Input.RegisterForControllerStateChanges(changes => {
    for (const change of changes) {
      const pressed = Boolean(change.ulUpperButtons & (1 << 18));
      if (pressed && controller === undefined) {
        controller = change.unControllerIndex;
        if (!session) hold = window.setTimeout(begin, 400);
      } else if (!pressed && controller === change.unControllerIndex) {
        controller = undefined;
        void release();
        hold = undefined;
      }
    }
  });
  return () => { subscription.unregister(); discard(); };
}
