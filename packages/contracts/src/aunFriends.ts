import * as Schema from "effect/Schema";

const Aid = Schema.String.check(Schema.isPattern(/^[a-z0-9_][a-z0-9_.@-]{0,253}$/));
const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/));
const Base = { type: Schema.Literal("t3.aun.friends.v1"), v: Schema.Literal(1), id: Id };
const RequestFields = {
  aid: Aid,
  label: Schema.String.check(Schema.isMaxLength(256)),
  ownerAid: Aid,
  requestId: Id,
  peerAid: Aid,
  revision: Id,
  introduction: Schema.String.check(Schema.isMaxLength(4096)),
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
};
const ActiveRequest = Schema.Struct({
  ...RequestFields,
  state: Schema.optionalKey(Schema.Literals(["pending", "processing"])),
});
const HistoryRequest = Schema.Struct({
  ...RequestFields,
  state: Schema.Literals(["approved", "rejected", "expired", "invalidated"]),
});
export const AunFriendRequest = Schema.Union([ActiveRequest, HistoryRequest]);
export type AunFriendRequest = typeof AunFriendRequest.Type;
export function isAunFriendPending(request: AunFriendRequest) {
  return request.state === undefined || request.state === "pending";
}
export const isAunFriendHistory = Schema.is(HistoryRequest);
export const AunFriendCommand = Schema.Union([
  Schema.Struct({
    ...Base,
    kind: Schema.Literal("sync"),
    includeHistory: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ...Base,
    kind: Schema.Literal("decide"),
    aid: Aid,
    ownerAid: Aid,
    peerAid: Aid,
    requestId: Id,
    revision: Id,
    decision: Schema.Literals(["approve", "reject"]),
  }),
]);
export type AunFriendCommand = typeof AunFriendCommand.Type;
export const AunFriendResponse = Schema.Union([
  Schema.Struct({
    ...Base,
    kind: Schema.Literal("snapshot"),
    requests: Schema.Array(ActiveRequest).check(Schema.isMaxLength(256)),
    history: Schema.optionalKey(Schema.Array(HistoryRequest).check(Schema.isMaxLength(256))),
  }),
  Schema.Struct({
    ...Base,
    kind: Schema.Literal("result"),
    state: Schema.Literals(["approved", "rejected", "processing", "error"]),
  }),
]);
export type AunFriendResponse = typeof AunFriendResponse.Type;
export const isAunFriendCommand = Schema.is(AunFriendCommand);
export const isAunFriendResponse = Schema.is(AunFriendResponse);
