import { navigationConfig } from "../instances/instances";
import { createInvisibleNavigation } from "../navigation/createForegroundNavigation";
import { getHeadlessCoordinator, releaseHeadlessComposition } from "./createHeadlessCoordinator";

jest.mock("../instances/instances", () => ({ navigationConfig: jest.fn() }));
jest.mock("../navigation/createForegroundNavigation", () => ({
  createInvisibleNavigation: jest.fn(),
}));

it("waits for the saved origin on a cold background launch and never guesses after a read failure", async () => {
  (navigationConfig as jest.Mock).mockRejectedValueOnce(new Error("locked"));
  await expect(getHeadlessCoordinator()).rejects.toThrow("locked");
  expect(createInvisibleNavigation).not.toHaveBeenCalled();
  const origin = "https://other.example";
  (navigationConfig as jest.Mock).mockResolvedValueOnce({ webOrigin: origin, apiOrigin: origin });
  (createInvisibleNavigation as jest.Mock).mockResolvedValueOnce({
    coordinator: {},
    dispose: jest.fn(),
  });
  try {
    const first = await getHeadlessCoordinator();
    const next = "https://next.example";
    (navigationConfig as jest.Mock).mockResolvedValueOnce({ webOrigin: next, apiOrigin: next });
    (createInvisibleNavigation as jest.Mock).mockResolvedValueOnce({
      coordinator: {},
      dispose: jest.fn(),
    });
    expect(await getHeadlessCoordinator()).not.toBe(first);
    expect(createInvisibleNavigation).toHaveBeenLastCalledWith(
      expect.objectContaining({ webOrigin: next, apiOrigin: next }),
    );
    expect(createInvisibleNavigation).toHaveBeenCalledWith(
      expect.objectContaining({ webOrigin: origin, apiOrigin: origin }),
    );
  } finally {
    releaseHeadlessComposition();
  }
});
