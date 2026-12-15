import { expect, it } from "vitest";

import { parseConnectComputerReturnPath } from "../safe-redirect";

it("UT-HBA-09 accepts only the fixed review page and a bounded public flow token", () => {
  const flow = "a".repeat(43);

  expect(parseConnectComputerReturnPath("/connect-computer")).toBe(
    "/connect-computer",
  );
  expect(parseConnectComputerReturnPath(`/connect-computer?flow=${flow}`)).toBe(
    `/connect-computer?flow=${flow}`,
  );
  for (const wrong of [
    "https://example.test/connect-computer",
    "//example.test/connect-computer",
    "/connect-computer?code=ABCD-EFGH-JKLM",
    `/connect-computer?flow=${flow}&flow=${flow}`,
    "/connect-computer#fragment",
    "/connect-computer/../settings",
    `/connect-computer?flow=%2F${flow}`,
    "/connect-computer?next=/settings",
    "/connect-computer\n",
  ])
    expect(parseConnectComputerReturnPath(wrong)).toBeNull();
});
