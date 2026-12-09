import { type ChildProcess, spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";

/**
 * 手元の Vite の preview を、テストが渡した環境変数で、決まった番号のポートに動かす。記事の中の埋め込みの
 * テストは、隔離フレームのオリジン（EMBED_ORIGIN）を渡す（docs/decisions/embeds.md の 3。開発用の
 * http://127.0.0.1 を、reader の localhost と違うホスト名として使う）。通知のテストは、中継の先
 * （SENDO_DEV_URL）を自分の偽の通知のサーバーに向ける（fake-updates.ts）。
 * ポートが決まった番号なので、これを使うファイルは 1 本ずつ流す（playwright.config.ts の SERIAL_FILES）
 */

const APP = fileURLToPath(new URL("..", import.meta.url));
const VITE = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url));

export type RunningPreview = { stop: () => Promise<void> };

function status(port: number): Promise<number> {
  return new Promise((resolve) => {
    // preview は 127.0.0.1 で待ち受ける（vite.config.ts）。reader のホスト名（localhost）で頼む
    const request = httpRequest(
      `http://127.0.0.1:${port}/`,
      { headers: { host: `localhost:${port}` } },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.on("error", () => resolve(0));
    request.end();
  });
}

/** 手元の環境変数から、隔離フレームの設定だけを除いたもの（テストが渡した名前だけを効かせる） */
function inheritedEnv(): NodeJS.ProcessEnv {
  const { EMBED_ORIGIN: _origin, ...rest } = process.env;
  return rest;
}

export async function startPreview(
  port: number,
  env: Record<string, string>,
): Promise<RunningPreview> {
  const child: ChildProcess = spawn(
    process.execPath,
    // 起動待ちとテストは 127.0.0.1 につなぐので、設定によらず 127.0.0.1 で待ち受けさせる
    // （EMBED_ORIGIN のない preview は、既定では localhost で待ち受け、::1 だけのことがある）
    [VITE, "preview", "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
    { cwd: APP, env: { ...inheritedEnv(), ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  // 起こしている途中で時間切れになり、afterAll の stop に渡らなかったときも、ワーカーが終わるときに
  // preview を止める（残るとポートを持ったままになり、やり直しや同じ組のあとのテストが起こせない）。
  // ワーカーが SIGKILL で止められたときは効かない
  const killOnExit = () => child.kill("SIGTERM");
  process.once("exit", killOnExit);
  child.once("exit", () => process.off("exit", killOnExit));
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  };
  try {
    await expect
      .poll(
        () => {
          // 起動に失敗したら（ポートが埋まっている、など）、待たずに落とす
          if (child.exitCode !== null) throw new Error(`preview exited:\n${output}`);
          return status(port);
        },
        { timeout: 30_000 },
      )
      .toBe(200);
  } catch (error) {
    await stop();
    throw error;
  }
  return { stop };
}
