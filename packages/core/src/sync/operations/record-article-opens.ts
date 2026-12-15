import type { paths } from "../../api/schema.gen";
import { MAX_ACTIVITY_EVENTS } from "./record-activity";
import type { OpSpec } from "./spec";
import { check, noLocalChange, nothingAfterSend, nothingToUndo, undoByRequest } from "./spec";

type ActivityEvents =
  paths["/activity"]["post"]["requestBody"]["content"]["application/json"]["events"];

interface ArticleOpenEvent {
  id: string;
  articleId: string;
  occurredAt: string;
}

/** 前の版で積んだ開封の記録。sendo は受けても記録しない。手元に残っていれば送って捨てる */
export type RecordArticleOpensOp = { kind: "recordArticleOpens"; events: ArticleOpenEvent[] };

export const recordArticleOpens: OpSpec<RecordArticleOpensOp, null> = {
  key: () => "articleOpens",
  merge: (previous, next) => {
    const events = [...previous.events];
    const ids = new Set(events.map(({ id }) => id));
    for (const event of next.events) {
      if (ids.has(event.id)) continue;
      if (events.length === MAX_ACTIVITY_EVENTS) return null;
      ids.add(event.id);
      events.push(event);
    }
    return { kind: "recordArticleOpens", events };
  },
  applyLocally: noLocalChange,
  send: async (op, { client }) => {
    // sendo の版 3 から、この形は OpenAPI の型にない。sendo は形の合わない項目を記録せずに 200 で答えるので
    // （sendo-feed/sendo#820）、今までどおり送って捨てる
    const events = op.events as unknown as ActivityEvents;
    check(await client.POST("/activity", { body: { events } }));
    return {};
  },
  undo: nothingToUndo,
  afterSend: nothingAfterSend,
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: [],
  rejectionNotice: null,
};
