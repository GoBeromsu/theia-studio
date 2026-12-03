// On every SSE blocker.created the app fires a browser notification (C6) and shows an in-app toast that links to
// the blockers screen of that video. Mounted once by the shell so it works on every screen.
import { useState } from "react";
import { Link } from "react-router";
import type { SseBlockerCreated } from "@studio/contracts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { SCOPE_LABEL } from "./model.ts";

function notificationText(event: SseBlockerCreated): { title: string; body: string } {
  const title =
    event.scope === "machine_check" ? `기계 검사 실패: ${event.card}` : `결정이 필요합니다 (${SCOPE_LABEL[event.scope]}): ${event.card}`;
  return { title, body: event.detail };
}

function showBrowserNotification(event: SseBlockerCreated): void {
  if (typeof Notification === "undefined") return;
  const { title, body } = notificationText(event);
  const show = () => new Notification(title, { body, tag: event.blocker_id });
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default") {
    void Notification.requestPermission().then((p) => {
      if (p === "granted") show();
    });
  }
}

export function BlockerNotifier() {
  const [toasts, setToasts] = useState<SseBlockerCreated[]>([]);

  useSseEvent((event) => {
    if (event.type !== "blocker.created") return;
    showBrowserNotification(event);
    setToasts((list) => [...list.filter((t) => t.blocker_id !== event.blocker_id), event]);
  });

  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack">
      {toasts.map((t) => (
        <div className="toast" key={t.blocker_id} data-testid="toast">
          <div>{notificationText(t).title}</div>
          <div>{t.detail}</div>
          <Link to={`/blockers/${t.video_id}`}>
            결정하러 가기
          </Link>{" "}
          <button type="button" onClick={() => setToasts((list) => list.filter((x) => x.blocker_id !== t.blocker_id))}>
            닫기
          </button>
        </div>
      ))}
    </div>
  );
}
