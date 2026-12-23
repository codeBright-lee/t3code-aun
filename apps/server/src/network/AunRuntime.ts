import type { AunTextMessage } from "@t3tools/network-aun/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
import * as ServerActivation from "../serverActivation.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";
import * as AunFriendsBridge from "./AunFriendsBridge.ts";
import * as AunInboundMessages from "./AunInboundMessages.ts";
import * as AunReplies from "./AunReplies.ts";
import * as AunSharing from "./AunSharing.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sharing = yield* AunSharing.AunSharing;
    const friends = yield* AunFriendsBridge.AunFriendsBridge;
    const replies = yield* AunReplies.AunReplies;
    const inbound = yield* AunInboundMessages.AunInboundMessages;
    const messages = yield* Queue.bounded<AunTextMessage>(32);
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    yield* Stream.fromQueue(messages).pipe(
      Stream.mapEffect((message) => inbound.handle(message), { concurrency: 4 }),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* ServerActivation.forkParked(
      Effect.gen(function* () {
        const server = yield* HttpServer.HttpServer;
        const address = server.address;
        if (typeof address === "string" || !("port" in address)) return;
        yield* sharing.run({
          host: loopbackUrlHostForAddress(address).replace(/^\[|\]$/gu, ""),
          port: address.port,
          onFriends: (message) =>
            runPromise(friends.execute(message.payload, message.isAuthorized)).then(message.reply),
          onMessage: (message) => {
            if (Queue.offerUnsafe(messages, message)) return;
            return runPromise(
              Effect.logWarning("Dropped an AUN inbound message because the task queue is full", {
                peerAid: message.peerAid,
                messageId: message.messageId,
              }).pipe(
                Effect.andThen(
                  replies.send(message.reply, "T3 Code 当前任务队列已满，请稍后重试。"),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("AUN queue error reply could not be sent", { cause }),
                ),
              ),
            ).then(() => undefined);
          },
        });
      }),
    );
  }),
).pipe(Layer.provide(AunInboundMessages.layer), Layer.provide(AunReplies.layer));
