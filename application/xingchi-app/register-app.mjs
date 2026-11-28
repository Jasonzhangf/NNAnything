import { writeStageJson } from "../sdk/app-runtime.mjs";

const REGISTER_URL = "https://xingchiapi.com/register";

/**
 * Standardized authorized-account registration node.
 * Isolated by profileId, stops immediately on active CAPTCHA/challenge,
 * and never logs or persists plaintext passwords.
 */
export async function runXingchiRegister(accountSpec, driver, options = {}) {
  const { email, profileId } = accountSpec;
  if (!email || !accountSpec.password) {
    return { schema: "nnanything.app.xingchi-register.v1", email, profileId, status: "invalid_input" };
  }

  await driver.goto(REGISTER_URL);
  const preSnap = await driver.observeRegisterPage();
  if (preSnap.hasActiveChallenge) {
    return {
      schema: "nnanything.app.xingchi-register.v1",
      email,
      profileId,
      status: "needs_human",
      reason: "active_challenge_or_captcha",
      closedSpace: false,
    };
  }

  await driver.submitRegistrationForm({ email, password: accountSpec.password });
  const postSnap = await driver.observeRegisterPage();
  const closedSpace = await driver.closeAndRelease();

  const receipt = {
    schema: "nnanything.app.xingchi-register.v1",
    email,
    profileId,
    status: postSnap.onDashboard ? "registered" : "unverified",
    closedSpace,
  };

  if (options.outputJsonPath) {
    receipt.outputJsonPath = await writeStageJson(options.outputJsonPath, receipt);
  }
  return receipt;
}
