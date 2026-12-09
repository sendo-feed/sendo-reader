import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/**
 * 偽の sendo の通知（WebSocket の /api/v1/sync/updates と、管理者の今の状態の通知
 * /api/v1/admin/status/updates）。画面のワーカー（同期の通知）と System の画面（今の状態の通知）は、
 * vite preview の中継（SENDO_DEV_URL）を通って、ここにつなぐ。どちらの接続かは request.url で見分ける。
 * HTTP の /api は、これまでどおり Playwright が偽の sendo に答えさせる（fake-sendo.ts）。
 *
 * 通知を確かめるテストは、自分の preview（x-embed-preview.ts の startPreview）の中継の先をここに向ける。
 * ほかのテストと共有する preview（playwright.config.ts の webServer）の中継の先は、だれも待ち受けない
 * NO_UPDATES_PORT にする。共有の preview の先にこのサーバーを立てると、並んで動くほかのテストのページも
 * つないできて、接続の数や順を確かめられなくなるため
 */
export const NO_UPDATES_PORT = 8798;

export type UpdatesConnection = {
  request: IncomingMessage;
  /** sendo からの知らせを送る */
  send(text: string): void;
  /** sendo の側から閉じる */
  close(code: number): void;
  /** ブラウザが閉じるフレームを送ってきたら、そのコード */
  closedByBrowser: Promise<number>;
};

export type FakeUpdates = {
  connections: UpdatesConnection[];
  stop(): Promise<void>;
};

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(opcode: number, payload: Buffer): Buffer {
  if (payload.length >= 126) throw new Error("短いフレームだけを送る");
  return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
}

/** port で待ち受ける。テストのファイルごとに、ほかと重ならない番号を使う */
export async function startFakeUpdates(port: number): Promise<FakeUpdates> {
  const connections: UpdatesConnection[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  server.on("upgrade", (request: IncomingMessage, socket: Duplex) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    if (
      !request.url?.startsWith("/api/v1/sync/updates") &&
      !request.url?.startsWith("/api/v1/admin/status/updates")
    ) {
      socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}${GUID}`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    // ブラウザから届くのは、閉じるフレームと pong だけ。閉じるフレームなら、コードを覚えて閉じる
    // （ブラウザのフレームはマスクしてある。長さ 2 の本文の前に、4 バイトの鍵が付く）
    const closedByBrowser = new Promise<number>((resolve) => {
      socket.on("data", (chunk: Buffer) => {
        if (((chunk[0] ?? 0) & 0x0f) !== 0x8) return;
        const mask = chunk.subarray(2, 6);
        const body = chunk.subarray(6, 8).map((byte, i) => byte ^ (mask[i] ?? 0));
        resolve(body.length === 2 ? ((body[0] ?? 0) << 8) | (body[1] ?? 0) : 1005);
        socket.end(frame(0x8, Buffer.from(body)));
      });
    });
    connections.push({
      request,
      closedByBrowser,
      send: (text) => socket.write(frame(0x1, Buffer.from(text))),
      close: (code) => socket.end(frame(0x8, Buffer.from([code >> 8, code & 0xff]))),
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    connections,
    stop: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
