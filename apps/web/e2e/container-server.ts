import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type Server, type Socket, connect as tcpConnect } from "node:net";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";

/**
 * 画面を通したテストで、本番のコンテナのサーバー（dist-server/server.mjs。pnpm build で作る）を動かす道具。
 *
 * サーバーは起動するときに画面のファイルをすべて圧縮する（server/assets.ts）ので、1 回の起動に数秒かかる。
 * 版や設定を替えるテストは、版や設定ごとのサーバーを裏のポートで起こして同じワーカーのテストで使い回し、
 * 画面が開くポート（表のポート）では FrontDoor が、つなぎ先を替えて中継する。画面から見ると、表のポートの
 * サーバーが、別の版や設定のサーバーに起こし直されたのと同じになる（つなぎ先を替えるときは、開いている接続を
 * すべて切る。止めるときは、表のポートで受けるのもやめる）。中継は TCP のまま流すだけで、応答を書き換えない。
 *
 * 使い回すサーバーは、ファイルを替えず、要求ごとの状態も持たない（同じ版のファイルを返すだけ）ので、前の
 * テストが何をしたかによらず同じに答える。テストは組に散って、どの順でも流れる（playwright.config.ts）ので、
 * 使い回しはワーカーの中だけにし、どのテストも、使うサーバーがまだなければ自分で起こす
 */

export const SERVER = fileURLToPath(new URL("../dist-server/server.mjs", import.meta.url));

export type Running = { process: ChildProcess; output: () => string };

/** このワーカーで動かしているサーバー（起動の途中のものも含む） */
const children = new Set<ChildProcess>();
// ワーカーが終わるときに、残ったサーバーを止める（裏のポートを持ったまま残さない）
process.once("exit", () => {
  for (const child of children) child.kill("SIGKILL");
});

/** コンテナのサーバーを、本番と同じく環境変数で設定して動かす（受け始めるのは待たない） */
export function spawnServer(port: number, env: Record<string, string>, server = SERVER): Running {
  const child = spawn(process.execPath, [server], {
    env: {
      PATH: process.env.PATH ?? "",
      PORT: String(port),
      HOST: "127.0.0.1",
      // sendo の API は、テストの中の偽の sendo が答える（中継の先には届かない）
      SENDO_URL: "http://127.0.0.1:9",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  return { process: child, output: () => output };
}

/** コンテナのサーバーを動かし、受け始めるまで待つ */
export async function startServer(
  port: number,
  env: Record<string, string>,
  server = SERVER,
): Promise<Running> {
  const running = spawnServer(port, env, server);
  try {
    await expect
      .poll(
        () => {
          // 起動に失敗したら（ポートが埋まっている、など）、待たずに落とす
          if (!isAlive(running)) throw new Error(`server exited:\n${running.output()}`);
          return running.output();
        },
        { timeout: 30_000 },
      )
      .toContain("sendo-reader is listening");
  } catch (error) {
    running.process.kill("SIGKILL");
    throw error;
  }
  return running;
}

function isAlive(running: Running): boolean {
  return running.process.exitCode === null && running.process.signalCode === null;
}

export async function stopServer(running: Running): Promise<void> {
  if (!isAlive(running)) return;
  const exited = new Promise((resolve) => running.process.once("exit", resolve));
  running.process.kill("SIGTERM");
  await exited;
}

/**
 * 版や設定ごとに、裏のポートで起こしたサーバーを、ワーカーの中で使い回す。名前ごとに、決まったポートと、
 * 起こし方（DIST_DIR を作るなど）を渡す。止まっていたら起こし直す
 */
export class ServerPool {
  private readonly servers = new Map<string, Promise<Running>>();

  /** 名前のサーバーが受けているポート。なければ起こす */
  async ready(name: string, port: number, start: () => Promise<Running>): Promise<number> {
    for (;;) {
      const current = this.servers.get(name);
      if (current === undefined) {
        const started = start();
        this.servers.set(name, started);
        // 起こせなかったら、次に使うときに起こし直す
        started.catch(() => {
          if (this.servers.get(name) === started) this.servers.delete(name);
        });
        await started;
        return port;
      }
      if (isAlive(await current)) return port;
      // 止まっていたら（落ちたなど）、起こし直す
      if (this.servers.get(name) === current) this.servers.delete(name);
    }
  }

  /**
   * このワーカーで動かしているサーバーをすべて止める。起動を待っているものは待たずに止め、版のファイルを
   * 作っている途中のものは、作り終えて起こしたあとに止める（片付けのあとに、ファイルやサーバーを残さない）
   */
  async close(): Promise<void> {
    const starting = [...this.servers.values()];
    this.servers.clear();
    await stopAll();
    await Promise.allSettled(starting);
    await stopAll();
  }
}

/** このワーカーで動かしているサーバーをすべて止める。止まらなければ、5 秒で SIGKILL を送る */
async function stopAll(): Promise<void> {
  await Promise.all(
    [...children].map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(timer);
    }),
  );
}

/**
 * 画面が開く表のポート。裏のポートのサーバーへ、TCP のまま中継する。つなぎ先を替えると、開いている接続を
 * すべて切る（起こし直したサーバーには、前の接続は残らない）。止めると、表のポートで受けるのもやめる
 * （止めたサーバーと同じく、つなごうとしても断られる）
 */
export class FrontDoor {
  private server: Server | null = null;
  private target: number | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly port: number) {}

  /** 表のポートのつなぎ先を、裏の port のサーバーにする */
  async serve(port: number): Promise<void> {
    this.target = port;
    this.disconnect();
    if (this.server !== null) return;
    const server = createServer((client) => this.relay(client));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
  }

  /** 表のポートで受けるのをやめ、開いている接続を切る */
  async stop(): Promise<void> {
    this.target = null;
    const server = this.server;
    this.server = null;
    this.disconnect();
    if (server !== null) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private relay(client: Socket): void {
    if (this.target === null) {
      client.destroy();
      return;
    }
    const upstream = tcpConnect(this.target, "127.0.0.1");
    for (const socket of [client, upstream]) {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      // 片方が切れたら、もう片方も切る（エラーは、切れたことと同じに扱う）
      socket.on("error", () => {
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  }

  private disconnect(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }
}
