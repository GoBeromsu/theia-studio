// Folders (plan section 3 "영상 저장 폴더"): named folders holding reference videos, channels and the owner's videos.
// Item ids: ref_video -> ref_videos.id, channel -> channels.id, my_video -> YouTube video id of an owner video.
import type { Folder, FolderItem } from "@studio/contracts";
import type { InsightContext } from "./context.ts";
import { InsightError } from "./context.ts";
import { iso, newId } from "./util.ts";

interface FolderRow {
  id: string;
  name: string;
  created_at: string;
}

function items(ctx: InsightContext, folderId: string): FolderItem[] {
  return ctx.db.prepare("SELECT kind, ref_id FROM folder_items WHERE folder_id = ? ORDER BY added_at, rowid").all(folderId) as unknown as FolderItem[];
}

function toFolder(ctx: InsightContext, row: FolderRow): Folder {
  return { id: row.id, name: row.name, items: items(ctx, row.id), created_at: row.created_at };
}

function folderRow(ctx: InsightContext, id: string): FolderRow {
  const row = ctx.db.prepare("SELECT * FROM folders WHERE id = ?").get(id) as unknown as FolderRow | undefined;
  if (!row) throw new InsightError(404, "folder_not_found", `folder ${id} not found`);
  return row;
}

function itemExists(ctx: InsightContext, item: FolderItem): boolean {
  switch (item.kind) {
    case "ref_video":
      return ctx.db.prepare("SELECT 1 FROM ref_videos WHERE id = ?").get(item.ref_id) !== undefined;
    case "channel":
      return ctx.db.prepare("SELECT 1 FROM channels WHERE id = ?").get(item.ref_id) !== undefined;
    case "my_video":
      return (
        ctx.db
          .prepare("SELECT 1 FROM ref_videos r JOIN channels c ON c.id = r.channel_id WHERE c.is_mine = 1 AND r.youtube_video_id = ? UNION SELECT 1 FROM my_video_stats WHERE youtube_video_id = ?")
          .get(item.ref_id, item.ref_id) !== undefined
      );
  }
}

export function listFolders(ctx: InsightContext): Folder[] {
  return (ctx.db.prepare("SELECT * FROM folders ORDER BY created_at, rowid").all() as unknown as FolderRow[]).map((row) => toFolder(ctx, row));
}

export function createFolder(ctx: InsightContext, name: string): Folder {
  const trimmed = name.trim();
  if (!trimmed) throw new InsightError(400, "invalid_name", "folder name must not be empty");
  const row: FolderRow = { id: newId("fld", ctx.now()), name: trimmed, created_at: iso(ctx.now()) };
  ctx.db.prepare("INSERT INTO folders (id, name, created_at) VALUES (?, ?, ?)").run(row.id, row.name, row.created_at);
  return toFolder(ctx, row);
}

/** Adds an item; adding the same item twice is a no-op. */
export function addFolderItem(ctx: InsightContext, folderId: string, item: FolderItem): Folder {
  const row = folderRow(ctx, folderId);
  if (!itemExists(ctx, item)) throw new InsightError(404, "item_not_found", `${item.kind} ${item.ref_id} not found`);
  ctx.db.prepare("INSERT OR IGNORE INTO folder_items (folder_id, kind, ref_id, added_at) VALUES (?, ?, ?, ?)").run(folderId, item.kind, item.ref_id, iso(ctx.now()));
  return toFolder(ctx, row);
}

export function removeFolderItem(ctx: InsightContext, folderId: string, item: FolderItem): Folder {
  const row = folderRow(ctx, folderId);
  const result = ctx.db.prepare("DELETE FROM folder_items WHERE folder_id = ? AND kind = ? AND ref_id = ?").run(folderId, item.kind, item.ref_id);
  if (result.changes === 0) throw new InsightError(404, "item_not_found", `${item.kind} ${item.ref_id} is not in folder ${folderId}`);
  return toFolder(ctx, row);
}
