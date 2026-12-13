import { putSyncedSetting, removeSyncedSetting } from "../../db/synced-settings";
import type { DeviceType, JsonValue, SettingItem } from "../../models";
import { MAX_SETTINGS_PER_REQUEST } from "../../settings";
import type { OpSpec } from "./spec";
import { check, nothingAfterSend, undoByRequest } from "./spec";

/**
 * 設定を置く ／ 消す（docs/decisions/settings.md）。同じ名前は、put と remove のどちらか一方に
 * 1 度だけ入れる
 */
export type SetSettingsOp = {
  kind: "setSettings";
  deviceType: DeviceType;
  put: SettingItem[];
  remove: string[];
};

export const setSettings: OpSpec<SetSettingsOp, null> = {
  key: (op) => `settings:${op.deviceType}`,
  merge: (previous, next) => {
    if (previous.deviceType !== next.deviceType) return null;
    // 同じ名前は、最後の操作だけを残す
    const touched = new Set([...next.put.map((item) => item.name), ...next.remove]);
    return {
      kind: "setSettings",
      deviceType: next.deviceType,
      put: [...previous.put.filter((item) => !touched.has(item.name)), ...next.put],
      remove: [...previous.remove.filter((name) => !touched.has(name)), ...next.remove],
    };
  },
  applyLocally: async (tx, op) => {
    for (const name of op.remove) await removeSyncedSetting(tx, op.deviceType, name);
    for (const item of op.put) await putSyncedSetting(tx, op.deviceType, item.name, item.value);
  },
  send: async (op, { client }) => {
    // 1 回に送れる数（100 項目）ごとに分ける。何度送っても同じ結果になるので、途中で届かなく
    // なったら、次は最初から送り直す
    const entries: ({ put: SettingItem } | { remove: string })[] = [
      ...op.remove.map((name) => ({ remove: name })),
      ...op.put.map((item) => ({ put: item })),
    ];
    for (let i = 0; i < entries.length; i += MAX_SETTINGS_PER_REQUEST) {
      const chunk = entries.slice(i, i + MAX_SETTINGS_PER_REQUEST);
      check(
        await client.PATCH("/settings/{deviceType}", {
          params: { path: { deviceType: op.deviceType } },
          body: {
            put: chunk.flatMap((entry) => ("put" in entry ? [entry.put] : [])),
            remove: chunk.flatMap((entry) => ("remove" in entry ? [entry.remove] : [])),
          },
        }),
      );
    }
    return {};
  },
  undo: async (op, { api, write, signal }) => {
    // 手元には、置き換える前の値がない。sendo の今の値を読み、この操作が触った項目を置き直す
    // （名前の形や値の大きさで断られた、項目の数や合計の上限を超えた。settings.md の 7）
    const { items } = check(
      await api.client(signal).GET("/settings/{deviceType}", {
        params: { path: { deviceType: op.deviceType } },
      }),
    );
    const current = new Map(items.map((item) => [item.name, item.value]));
    await write(async (tx) => {
      for (const name of [...op.put.map((item) => item.name), ...op.remove]) {
        if (current.has(name)) {
          await putSyncedSetting(tx, op.deviceType, name, (current.get(name) ?? null) as JsonValue);
        } else {
          await removeSyncedSetting(tx, op.deviceType, name);
        }
      }
    });
  },
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["settings"],
  rejectionNotice: null,
};
