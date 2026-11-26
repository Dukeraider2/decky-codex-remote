import { callable } from "@decky/api";
import { Focusable, GamepadButton } from "@decky/ui";
import { useEffect, useRef, useState } from "react";

const readiness = callable<[], string>("dictation_readiness");
const start = callable<[string], void>("start_dictation");
const finish = callable<[string], {text: string; backend: string}>("finish_dictation");
const cancel = callable<[string], void>("cancel_dictation");

type Recording = { id: string; ready: Promise<void>; released: boolean; timeout: number };

export function Dictate({ onText }: { onText: (text: string) => void }) {
  const active = useRef<Recording | null>(null);
  const [message, setMessage] = useState("Hold to dictate");

  const [availability, setAvailability] = useState("Checking microphone tools…");

  useEffect(() => {
    let mounted = true;
    readiness().then(reason => {
      if (mounted) setAvailability(reason);
    }).catch(error => {
      if (mounted) setAvailability(String(error));
    });
    return () => { mounted = false; };
  }, []);

  function discard() {
    const recording = active.current;
    if (!recording) return;
    active.current = null;
    window.clearTimeout(recording.timeout);
    void recording.ready.then(() => cancel(recording.id)).catch(() => {});
    setMessage("Hold to dictate");
  }

  useEffect(() => {
    const hidden = () => { if (document.hidden) discard(); };
    window.addEventListener("blur", discard);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("blur", discard);
      document.removeEventListener("visibilitychange", hidden);
      discard();
    };
  }, []);

  function begin() {
    if (availability || active.current) return;
    const id = crypto.randomUUID();
    const recording = { id, ready: start(id), released: false, timeout: window.setTimeout(discard, 20000) };
    active.current = recording;
    setMessage("Opening microphone…");
    void recording.ready.then(() => {
      if (active.current === recording && !recording.released) setMessage("Recording… Release to transcribe");
    }).catch(error => {
      if (active.current === recording) {
        discard();
        setMessage(String(error));
      }
    });
  }

  async function release() {
    const recording = active.current;
    if (!recording || recording.released) return;
    recording.released = true;
    window.clearTimeout(recording.timeout);
    setMessage("Transcribing… Back to cancel");
    try {
      await recording.ready;
      if (active.current !== recording) return;
      const result = await finish(recording.id);
      if (active.current !== recording) return;
      if (result.text) onText(result.text);
      setMessage(result.text ? result.backend + " · Hold to dictate again" : "No speech detected");
    } catch (error) {
      if (active.current === recording) setMessage(String(error));
    } finally {
      if (active.current === recording) active.current = null;
    }
  }

  return <Focusable role="button" tabIndex={0} className="codexRemoteButton codexRemoteButtonQuiet"
    onOKActionDescription="Hold to dictate"
    onButtonDown={e => {
      if (e.detail.button === GamepadButton.OK && !e.detail.is_repeat) begin();
      if (e.detail.button === GamepadButton.CANCEL) discard();
    }}
    onButtonUp={e => { if (e.detail.button === GamepadButton.OK) void release(); }}
    onPointerDown={e => { if (e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); begin(); } }}
    onPointerUp={() => void release()} onPointerCancel={discard}
    onGamepadBlur={discard} onBlur={discard}
  aria-disabled={Boolean(availability)}
  >{availability || message}</Focusable>;
}
