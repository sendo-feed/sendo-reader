import type { Feed, FeedFetchState } from "../models";
import type { Executor } from "./database";
import { deleteSetting, getSetting, setSetting } from "./settings";

const AUTO_TAGGING_AVAILABLE_KEY = "sync.autoTaggingAvailable";

/** 同期や購読の応答で受け取った購読を置く。 */
export async function putFeed(tx: Executor, feed: Feed): Promise<void> {
  await tx.run(
    `insert into feeds (
      id, url, title, display_name, site_url, folder_id, icon_url, created_at,
      workspace_id, synced_workspace_id, subscription_id, auto_tagging, fetch_status,
      last_error_code, relocation_url, relocation_title, relocation_site_url
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?9, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
    on conflict (id) do update set
      url = excluded.url, title = excluded.title, display_name = excluded.display_name,
      site_url = excluded.site_url, folder_id = excluded.folder_id, icon_url = excluded.icon_url,
      created_at = excluded.created_at, workspace_id = excluded.workspace_id,
      synced_workspace_id = excluded.synced_workspace_id, subscription_id = excluded.subscription_id,
      auto_tagging = excluded.auto_tagging, fetch_status = excluded.fetch_status,
      last_error_code = excluded.last_error_code, relocation_url = excluded.relocation_url,
      relocation_title = excluded.relocation_title,
      relocation_site_url = excluded.relocation_site_url`,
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
      ...fetchStateColumns(feed.fetchState),
    ],
  );
}

/** 取得の状態を、列（fetch_status、last_error_code、relocation_url、relocation_title、relocation_site_url）にする */
function fetchStateColumns(state: FeedFetchState | undefined): (string | null)[] {
  const candidate = state?.relocationCandidate ?? null;
  return [
    state?.status ?? null,
    state?.lastErrorCode ?? null,
    candidate?.url ?? null,
    candidate?.title ?? null,
    candidate?.siteUrl ?? null,
  ];
}

/** 列から取得の状態を組み立てる。fetch_status が null なら、受け取っていない（undefined） */
export function fetchStateFromRow(row: {
  fetch_status: string | null;
  last_error_code: string | null;
  relocation_url: string | null;
  relocation_title: string | null;
  relocation_site_url: string | null;
}): FeedFetchState | undefined {
  if (row.fetch_status === null) return undefined;
  return {
    status: row.fetch_status,
    lastErrorCode: row.last_error_code,
    relocationCandidate:
      row.relocation_url === null
        ? null
        : {
            url: row.relocation_url,
            title: row.relocation_title,
            siteUrl: row.relocation_site_url,
          },
  };
}

/** sendo から取得の状態を受け取っていない購読（この列を足す前に置いた購読）があるか */
export async function hasUnknownFetchState(db: Executor): Promise<boolean> {
  const [row] = await db.all<{ id: string }>(
    "select id from feeds where fetch_status is null limit 1",
  );
  return row !== undefined;
}

/**
 * GET /feeds の応答の取得の状態を、まだ受け取っていない購読（fetch_status が null の行）にだけ置く。値のある行は、
 * 同期で届いた値なので、応答より新しいことがある（上書きしない）。置いたら true
 */
export async function fillFetchState(
  tx: Executor,
  items: readonly { id: string; fetchState: FeedFetchState }[],
): Promise<boolean> {
  const rows = await tx.all<{ id: string }>(
    `update feeds set
       fetch_status = json_extract(item.value, '$[1]'),
       last_error_code = json_extract(item.value, '$[2]'),
       relocation_url = json_extract(item.value, '$[3]'),
       relocation_title = json_extract(item.value, '$[4]'),
       relocation_site_url = json_extract(item.value, '$[5]')
     from json_each(?) as item
     where feeds.id = json_extract(item.value, '$[0]') and feeds.fetch_status is null
     returning feeds.id`,
    [JSON.stringify(items.map(({ id, fetchState }) => [id, ...fetchStateColumns(fetchState)]))],
  );
  return rows.length > 0;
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

/** sendo から autoTagging を受け取っていない購読があるか */
export async function hasUnknownAutoTagging(db: Executor): Promise<boolean> {
  const [row] = await db.all<{ id: string }>(
    "select id from feeds where auto_tagging is null limit 1",
  );
  return row !== undefined;
}

/**
 * GET /feeds の応答の autoTagging を、まだ受け取っていない購読（null の行）にだけ置く。値のある行は、
 * 同期で届いたか手元で切り替えた値なので、応答より新しいことがある（上書きしない）。置いたら true
 */
export async function fillAutoTagging(
  tx: Executor,
  items: readonly { id: string; autoTagging: boolean }[],
): Promise<boolean> {
  const rows = await tx.all<{ id: string }>(
    `update feeds set auto_tagging = json_extract(item.value, '$.autoTagging')
     from json_each(?) as item
     where feeds.id = json_extract(item.value, '$.id') and feeds.auto_tagging is null
     returning feeds.id`,
    [
      JSON.stringify(
        items.map(({ id, autoTagging }) => ({ id, autoTagging: autoTagging ? 1 : 0 })),
      ),
    ],
  );
  return rows.length > 0;
}
