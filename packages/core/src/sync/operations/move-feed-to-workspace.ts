import type { OpSpec } from "./spec";
import { check, undoByRequest } from "./spec";

/** 購読をワークスペースに入れる（null はどこにも入れない） */
export type MoveFeedToWorkspaceOp = {
  kind: "moveFeedToWorkspace";
  feedId: string;
  subscriptionId: string;
  workspaceId: string | null;
};

export const moveFeedToWorkspace: OpSpec<MoveFeedToWorkspaceOp, "workspace"> = {
  key: (op) => op.feedId,
  merge: (previous, next) => (previous.subscriptionId === next.subscriptionId ? next : null),
  applyLocally: async (tx, op) => {
    await tx.run(
      `update feeds set workspace_id = ?1 where id = ?2 and subscription_id = ?3
         and (?1 is null or exists (select 1 from workspaces where id = ?1 and deleted_locally = 0))`,
      [op.workspaceId, op.feedId, op.subscriptionId],
    );
  },
  send: async (op, { client }) => {
    check(
      await client.PATCH("/feeds/{id}", {
        params: { path: { id: op.feedId } },
        body: { workspaceId: op.workspaceId, subscriptionId: op.subscriptionId },
      }),
    );
    return {};
  },
  undo: async (op, { api, write, signal }) => {
    const current = check(await api.client(signal).GET("/feeds")).items.find(
      (feed) => feed.id === op.feedId,
    );
    await write(async (tx) => {
      if (current === undefined) {
        await tx.run("delete from feeds where id = ? and subscription_id = ?", [
          op.feedId,
          op.subscriptionId,
        ]);
      } else {
        await tx.run(
          "update feeds set workspace_id = ?1, synced_workspace_id = ?1, subscription_id = ?2 where id = ?3 and subscription_id = ?4",
          [
            current.workspaceId ?? null,
            current.subscriptionId ?? null,
            op.feedId,
            op.subscriptionId,
          ],
        );
      }
    });
  },
  afterSend: async (tx, op) => {
    await tx.run("update feeds set synced_workspace_id = ? where id = ? and subscription_id = ?", [
      op.workspaceId,
      op.feedId,
      op.subscriptionId,
    ]);
    return {};
  },
  sentTables: [],
  undoByResponse: undoByRequest,
  rejectedTables: ["workspaces", "feeds"],
  rejectionNotice: "workspace",
};
