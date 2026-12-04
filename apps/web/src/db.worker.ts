// 手元の DB と同期を持つワーカー（タブごとに 1 つ）。代表になったものだけが DB を開く
// （docs/decisions/local-first.md）。ここは @sendo-reader/core/web/worker を動かすだけ
import { runReaderWorker } from "@sendo-reader/core/web/worker";

runReaderWorker();
