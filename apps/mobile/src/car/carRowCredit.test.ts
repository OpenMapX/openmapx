import type { Attribution } from "@openmapx/mobility-core/attribution";
import { groundSessionFixture } from "@openmapx/navigation-session/testing";
import { activeLimitCredit } from "./carRowCredit";

const STEP_CREDIT: Attribution[] = [{ sourceId: "step", name: "Step source" }];

function packageWithMatchedLimit(stepLimit: number) {
  const { startPackage } = groundSessionFixture().payload;
  startPackage.capturedLiveSpeedLimits = [50];
  Object.assign(startPackage.route.steps[0] ?? {}, {
    speedLimit: stepLimit,
    fieldContributors: { speedLimit: STEP_CREDIT },
  });
  return startPackage;
}

describe("activeLimitCredit for a matched limit without a supplier", () => {
  const progress = { segmentIndex: 0, currentStepIndex: 0 };

  it("credits the step that states the same limit", () => {
    expect(activeLimitCredit(packageWithMatchedLimit(50), progress, 50)).toEqual(STEP_CREDIT);
  });

  it("credits nobody when the step states another limit", () => {
    expect(activeLimitCredit(packageWithMatchedLimit(30), progress, 50)).toBeUndefined();
  });
});
