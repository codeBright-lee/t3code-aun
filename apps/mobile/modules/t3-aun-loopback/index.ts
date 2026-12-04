import { requireNativeModule } from "expo";

export type AunSocketEvent = {
  readonly type: "open" | "data" | "end" | "close";
  readonly streamId: string;
  readonly data?: string;
  readonly error?: string;
};

export interface AunLoopbackModule {
  start(preferredPort?: number): Promise<{ port: number }>;
  stop(): Promise<void>;
  write(streamId: string, base64: string): Promise<void>;
  ackRead(streamId: string): void;
  endOutput(streamId: string): Promise<void>;
  close(streamId: string): Promise<void>;
  addListener(event: "onSocket", listener: (event: AunSocketEvent) => void): { remove(): void };
}

export function getAunLoopbackModule(): AunLoopbackModule {
  return requireNativeModule<AunLoopbackModule>("T3AunLoopback");
}
