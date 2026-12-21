import type { SessionRepository } from "../storage/SessionRepository";
import { nativeCar } from "./nativeCar";
import { publishCarState } from "./publishCarState";

jest.mock("./nativeCar", () => ({ nativeCar: jest.fn() }));

import { groundSessionFixture } from "../storage/testing/sessionFixture";

it("publishes without a phone, drops stale revisions, coalesces and clears on termination", async () => {
  jest.useFakeTimers();
  const publish = jest.fn(async (_json: string) => {});
  const published = (index: number) => {
    const call = publish.mock.calls[index];
    if (!call) throw new Error(`nothing was published at call ${index}`);
    return JSON.parse(call[0]);
  };
  (nativeCar as jest.Mock).mockReturnValue({ publish });
  let session: object | null = {
    ...groundSessionFixture(),
    kind: "ground",
    status: "active",
    sessionId: "s",
    revision: 3,
    locale: "en",
    units: "metric",
  };
  const repository = {
    instance: "https://a.example",
    ownsDeviceWork: async () => true,
    loadActive: async () => session,
    readTerminalAck: async () => ({ finalRevision: 4, finalStatus: "arrived" }),
  } as unknown as SessionRepository;
  await publishCarState(repository, 1000, true);
  expect(published(0).origin).toBe(repository.instance);
  expect(published(0).message.payload.snapshot.revision).toBe(3);
  session = { ...session, revision: 2 };
  await publishCarState(repository, 1100, true);
  expect(publish).toHaveBeenCalledTimes(1);
  session = { ...session, revision: 4 };
  await publishCarState(repository, 1200);
  expect(publish).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1000);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(published(1).message.payload.snapshot.type).toBe("progress");
  session = null;
  await publishCarState(repository, 3000, true);
  expect(published(2)).toMatchObject({
    origin: repository.instance,
    projection: null,
    message: { type: "session.stopped", payload: { finalStatus: "arrived", revision: 4 } },
  });
  jest.useRealTimers();
});

it("publishes a full snapshot when only ownership of a route field changes", async () => {
  const publish = jest.fn(async (_json: string) => {});
  (nativeCar as jest.Mock).mockReturnValue({ publish });
  const session = groundSessionFixture();
  const repository = {
    instance: "https://credits.example",
    loadActive: async () => ({ ...session, kind: "ground", status: "active" }),
  } as unknown as SessionRepository;
  await publishCarState(repository, 1000, true);
  session.revision++;
  session.payload.startPackage.route.fieldContributors = {
    geometry: [{ sourceId: "r", name: "Replacement" }],
  };
  await publishCarState(repository, 3000);
  expect(JSON.parse(publish.mock.calls[1]?.[0] ?? "{}").message.payload.snapshot).toMatchObject({
    type: "full",
    route: { fieldContributors: { geometry: [{ name: "Replacement" }] } },
  });
});

it.each([true, false])(
  "publishes the replacement directly or flushes the old stop on failure, started=%s",
  async (started) => {
    const { withCarReplacement } = require("./publishCarState");
    const publish = jest.fn(async (_json: string) => {});
    (nativeCar as jest.Mock).mockReturnValue({ publish });
    let session: ReturnType<typeof groundSessionFixture> | null = groundSessionFixture({
      sessionId: "old",
      status: "active",
    });
    const repository = {
      instance: "https://swap.example",
      loadActive: async () => session,
      ownsDeviceWork: async () => true,
      readTerminalAck: async () => ({ finalStatus: "stopped", finalRevision: 2 }),
    } as unknown as SessionRepository;
    await publishCarState(repository, 1000, true);
    await withCarReplacement(repository.instance, "old", async () => {
      session = null;
      await publishCarState(repository, 2000, true);
      expect(publish).toHaveBeenCalledTimes(1);
      if (started) {
        session = groundSessionFixture({ sessionId: "new", status: "active" });
        await publishCarState(repository, 3000, true);
      }
    });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(JSON.parse(publish.mock.calls[1]?.[0] ?? "{}").message).toMatchObject(
      started
        ? { type: "snapshot.update", sessionId: "new" }
        : { type: "session.stopped", payload: { sessionId: "old" } },
    );
  },
);
