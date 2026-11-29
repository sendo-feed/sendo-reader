import type { Feed } from "../models";
import type { Executor } from "./database";
import { deleteSetting, getSetting, setSetting } from "./settings";

const AUTO_TAGGING_AVAILABLE_KEY = "sync.autoTaggingAvailable";

/** 同期や購読の応答で受け取った購読を置く。 */
export async function putFeed(tx: Executor, feed: Feed): Promise<void> {
  await tx.run(
    `insert into feeds (
      id, url, title, display_name, site_url, folder_id, icon_url, created_at,
      workspace_id, synced_workspace_id, subscription_id, auto_tagging
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?9, ?9, ?10, ?11)
    on conflict (id) do update set
      url = excluded.url, title = excluded.title, display_name = excluded.display_name,
      site_url = excluded.site_url, folder_id = excluded.folder_id, icon_url = excluded.icon_url,
      created_at = excluded.created_at, workspace_id = excluded.workspace_id,
      synced_workspace_id = excluded.synced_workspace_id, subscription_id = excluded.subscription_id,
      auto_tagging = excluded.auto_tagging`,
    [
      feed.id,
      feed.url,
      feed.title,
      feed.displayName,
      feed.siteUrl,
      feed.folderId,
      feed.iconUrl,
      feed.createdAt,
      feed.workspaceId ?? null,
      feed.subscriptionId ?? null,
      feed.autoTagging === undefined ? null : feed.autoTagging ? 1 : 0,
    ],
  );
}

/**
 * 接続先の sendo が、購読ごとに自動のタグを付けないを選べるか（sendo の auto-tagging.md の 9）。
 * 同期の購読の項目か、フィードの応答に autoTagging があれば選べる。選べなければ切り替えを出さない
 */
export async function autoTaggingAvailable(db: Executor): Promise<boolean> {
  return (await getSetting(db, AUTO_TAGGING_AVAILABLE_KEY)) === "1";
}

/** 選べるかを置く。変わったら true */
export async function setAutoTaggingAvailable(db: Executor, available: boolean): Promise<boolean> {
  if (available === (await autoTaggingAvailable(db))) return false;
  if (available) await setSetting(db, AUTO_TAGGING_AVAILABLE_KEY, "1");
  else await deleteSetting(db, AUTO_TAGGING_AVAILABLE_KEY);
  return true;
}
