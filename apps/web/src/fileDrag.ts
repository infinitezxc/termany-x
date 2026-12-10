import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { apiUrl } from "./api";
import { isTauri } from "./env";

// Small file-sheet preview, encoded once rather than loading an image during
// the pointer gesture. The OS receives real file paths with copy semantics.
function dragIcon(): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 48;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(10, 4, 28, 38);
  ctx.strokeStyle = "#64748b";
  ctx.lineWidth = 2;
  ctx.strokeRect(10, 4, 28, 38);
  for (const y of [16, 23, 30]) {
    ctx.beginPath(); ctx.moveTo(16, y); ctx.lineTo(32, y); ctx.stroke();
  }
  return canvas.toDataURL("image/png");
}

/** Delegate from the viewer so rows and tabs share cancellation and status. */
export function useFileDrag(remote: string | undefined, moveFile: (file: string, dir: string) => void) {
  const [status, setStatus] = useState<string | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  useEffect(() => () => cleanup.current?.(), [remote]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if ((!isTauri && !remote) || event.button !== 0 || event.pointerType !== "mouse") return;
    suppressClick.current = false;
    const target = event.target as HTMLElement;
    if (target.closest("button, input, textarea")) return;
    const file = target.closest<HTMLElement>("[data-drag-file]")?.dataset.dragFile;
    if (!file) return;
    cleanup.current?.();
    const x = event.clientX, y = event.clientY;
    const viewer = event.currentTarget;
    const folderAt = (element: Element | null) => viewer.contains(element)
      ? element?.closest<HTMLElement>("[data-drop-folder]") ?? null
      : null;
    let highlighted: HTMLElement | null = null;
    let started = false;
    const stop = () => {
      window.removeEventListener("pointermove", move);
      highlighted?.classList.remove("file-drop-target");
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointerout", leaveWindow);
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
    };
    const cancel = () => { stop(); setStatus(null); };
    const keydown = (e: KeyboardEvent) => { if (e.key === "Escape") cancel(); };
    const release = (e: PointerEvent) => {
      const dir = folderAt(document.elementFromPoint(e.clientX, e.clientY))?.dataset.dropFolder;
      stop();
      if (started && remote && dir) moveFile(file, dir);
    };
    const leaveWindow = (e: PointerEvent) => {
      if (started && !e.relatedTarget && isTauri && (e.buttons & 1)) startNative();
    };
    const startNative = () => {
      // End DOM tracking before handing the gesture to the operating system.
      // The native promise requests this URL only after an accepted drop.
      stop();
      const downloadUrl = remote
        ? `${apiUrl()}/api/fs/download?${new URLSearchParams({ path: file, session: remote })}`
        : null;
      const mac = /Mac/.test(navigator.platform);
      const drag = mac || remote
        ? invoke("start_file_drag", { path: file, downloadUrl })
        : invoke("plugin:drag|start_drag", {
            item: [file], image: dragIcon(), options: { mode: "copy" },
            onEvent: new Channel(),
          });
      void drag.catch((error) => {
        setStatus(`Cannot drag file: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    const move = (e: PointerEvent) => {
      if (!(e.buttons & 1)) { cancel(); return; }
      if (!started && Math.hypot(e.clientX - x, e.clientY - y) < 5) return;
      started = true;
      suppressClick.current = true;
      setStatus(null);
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      if (isTauri && (!remote || !viewer.contains(hit))) {
        startNative();
        return;
      }
      highlighted?.classList.remove("file-drop-target");
      highlighted = folderAt(hit);
      highlighted?.classList.add("file-drop-target");
    };
    cleanup.current = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointerout", leaveWindow);
    window.addEventListener("keydown", keydown);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
  };
  return {
    status,
    handlers: {
      onPointerDown,
      onDragStart: (e: React.DragEvent) => {
        if (isTauri || (remote && (e.target as Element).closest("[data-drag-file]"))) e.preventDefault();
      },
      onClickCapture: (e: React.MouseEvent) => {
        if (suppressClick.current) {
          suppressClick.current = false;
          e.preventDefault(); e.stopPropagation();
        }
      },
    },
  };
}
