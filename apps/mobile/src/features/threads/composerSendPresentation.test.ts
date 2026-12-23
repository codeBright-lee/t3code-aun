import { describe, expect, it } from "vite-plus/test";

import { resolveComposerSendPresentation } from "./composerSendPresentation";

const idle = {
  editingQueuedMessage: false,
  running: false,
  canSteer: false,
  followUpBehavior: "queue",
  deliveryDeferred: false,
} as const;

describe("resolveComposerSendPresentation", () => {
  it("shows the outbox action when delivery is deferred", () => {
    const presentation = resolveComposerSendPresentation({ ...idle, deliveryDeferred: true });
    expect(presentation.label).toBe("Queue");
    expect(presentation.icon).toBe("tray.and.arrow.up");
    expect(resolveComposerSendPresentation(idle).icon).toBe("arrow.up");
  });

  it("never promises steering the provider cannot do", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: false,
      followUpBehavior: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.offersFollowUpChoice).toBe(false);
  });

  it("offers explicit steering only for a running turn and keeps the chosen send default", () => {
    for (const followUpBehavior of ["queue", "steer"] as const) {
      const input = { ...idle, running: true, canSteer: true, followUpBehavior };
      const presentation = resolveComposerSendPresentation(input);
      expect(presentation.offersFollowUpChoice).toBe(true);
      expect(presentation.action).toBe(followUpBehavior);
      expect(
        resolveComposerSendPresentation({ ...input, running: false }).offersFollowUpChoice,
      ).toBe(false);
      expect(
        resolveComposerSendPresentation({ ...input, editingQueuedMessage: true })
          .offersFollowUpChoice,
      ).toBe(false);
    }
  });
});
