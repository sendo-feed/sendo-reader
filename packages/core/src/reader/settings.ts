/**
 * 設定（docs/decisions/settings.md）。手元にすぐ反映し、操作キューに積む（送るのは同期）。ReaderCore の窓口から
 * 呼ぶ。なくなる一覧の設定を消す処理（enqueueListSettingsRemoval）は、フォルダや購読を消す書き込みと、Discord の
 * 購読をやめる操作からも使う。
 *
 * 入れ物（./context.ts）の決まりに従う。ユーザーとセッションは覚えず、使うたびに ctx から読む。
 */
import type { Executor } from "../db/database";
import { getSettingsSeed, listSyncedSettings, setSettingsSeed } from "../db/synced-settings";
import {
  DEVICE_TYPES,
  type DeviceType,
  type SettingItem,
  type SettingsChange,
  type Table,
} from "../models";
import { listSettingName, normalizeSettingsChange } from "../settings";
import { type CoreContext, throwIfSessionEnded } from "./context";

export class ReaderSettings {
  readonly #ctx: CoreContext;

  constructor(ctx: CoreContext) {
    this.#ctx = ctx;
  }

  /** その端末の種類の設定の項目（手元の DB だけを読む） */
  list(deviceType: DeviceType): Promise<SettingItem[]> {
    return listSyncedSettings(this.#ctx.db, deviceType);
  }

  /**
   * 設定を置く ／ 消す（既定に戻す）。名前は reader. で始める。名前の形が違う、値が大きすぎる、
   * 同じ名前が 2 度あるときは RangeError
   */
  async change(deviceType: DeviceType, change: SettingsChange): Promise<void> {
    requireDeviceType(deviceType);
    const { put, remove } = normalizeSettingsChange(change);
    if (put.length === 0 && remove.length === 0) return;
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      // 変えた項目は、移行待ちからも外す（消した項目が、移行待ちの値で戻らないように）
      await dropFromSettingsSeed(tx, deviceType, [...put.map((item) => item.name), ...remove]);
      await this.#ctx.enqueue(tx, { kind: "setSettings", deviceType, put, remove });
    });
    this.#ctx.emit(new Set<Table>(["settings"]));
  }

  /**
   * 前の版が localStorage に置いていた設定を、移行待ちとして手元に置く（docs/decisions/settings.md
   * の 9）。次に同期を最後まで終えたときに、sendo にない項目だけを送る。それまでは、手元にその
   * 名前の項目がない間、設定として使う。同じものを何度渡してもよい
   */
  async seed(deviceType: DeviceType, items: SettingItem[]): Promise<void> {
    requireDeviceType(deviceType);
    const { put } = normalizeSettingsChange({ put: items });
    this.#ctx.requireSignedIn();
    const session = this.#ctx.session;
    await this.#ctx.db.transaction(async (tx) => {
      throwIfSessionEnded(session);
      await setSettingsSeed(tx, put.length === 0 ? null : { deviceType, items: put });
    });
    this.#ctx.emit(new Set<Table>(["settings"]));
  }
}

/**
 * なくなる一覧の設定を、両方の端末の種類で消す（docs/decisions/settings.md の 3）。
 * ほかの端末が置いた設定がまだ同期で届いていないことがあるので、手元になくても送る。
 * online は、通信が要る操作が応答を受けて積むもの（CoreContext の enqueue）。消すものがあれば true
 */
export async function enqueueListSettingsRemoval(
  ctx: CoreContext,
  tx: Executor,
  paths: string[],
  online = false,
): Promise<boolean> {
  const remove = [...new Set(paths.flatMap((path) => listSettingName(path) ?? []))];
  if (remove.length === 0) return false;
  for (const deviceType of DEVICE_TYPES) {
    await dropFromSettingsSeed(tx, deviceType, remove);
    await ctx.enqueue(tx, { kind: "setSettings", deviceType, put: [], remove }, online);
  }
  return true;
}

async function dropFromSettingsSeed(
  tx: Executor,
  deviceType: DeviceType,
  names: readonly string[],
): Promise<void> {
  const seed = await getSettingsSeed(tx);
  if (seed === null || seed.deviceType !== deviceType) return;
  const dropped = new Set(names);
  const items = seed.items.filter((item) => !dropped.has(item.name));
  if (items.length !== seed.items.length) await setSettingsSeed(tx, { deviceType, items });
}

/** 端末の種類を確かめる（画面のワーカーの外から来た値なので） */
function requireDeviceType(value: unknown): asserts value is DeviceType {
  if (!DEVICE_TYPES.some((type) => type === value)) {
    throw new RangeError("端末の種類は mobile か desktop");
  }
}
