// Test doubles for the StudioDriver: the local fake Studio (pages over the W0b fake YouTube) and an in-memory
// publish_actions recorder. Tests only; nothing here talks to Google.
import type { StudioTask } from "@studio/youtube";
import type { StudioRecorder } from "../driver.ts";

export { FakeStudio, fakeStudioBrowser, type FakeStudioBrowser, type FakeStudioFaults, type FakeStudioRequest, type FakeStudioVideo } from "./fake-studio.ts";

export interface RecordedStudioAction {
  id: string;
  kind: StudioTask["kind"];
  videoId: string;
  request: Record<string, unknown>;
  status: "pending" | "done" | "failed";
  readback: unknown;
  error: string | null;
}

export interface MemoryRecorder extends StudioRecorder {
  readonly rows: RecordedStudioAction[];
}

export function memoryRecorder(): MemoryRecorder {
  const rows: RecordedStudioAction[] = [];
  const find = (id: string) => {
    const r = rows.find((x) => x.id === id);
    if (!r) throw new Error(`no studio action ${id}`);
    if (r.status !== "pending") throw new Error(`studio action ${id} is already ${r.status}`);
    return r;
  };
  return {
    rows,
    begin(task, _approval, _confirmation, request) {
      const id = `act_${rows.length + 1}`;
      rows.push({ id, kind: task.kind, videoId: task.videoId, request, status: "pending", readback: null, error: null });
      return id;
    },
    done(id, readback) {
      Object.assign(find(id), { status: "done", readback });
    },
    fail(id, error, readback) {
      Object.assign(find(id), { status: "failed", error, readback: readback ?? null });
    },
  };
}
