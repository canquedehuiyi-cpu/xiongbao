import { expect, test } from "bun:test";
import { mediaOf } from "@/components/approvals/describe-rules";
import { OLD_PRODUCT_LOWER } from "../../scripts/brand/guard/words";

/*
 * Approval records and audit rows from before v0.2.16 name the built-in tools under the legacy prefix,
 * and neither can be rewritten: the page reads those the way it reads the current prefix.
 */
test("a built-in tool under the earlier prefix is shown as private information, as under the current one", () => {
  expect(mediaOf("xiongbao/share_private_information").label).toBe("私密信息");
  expect(mediaOf(`${OLD_PRODUCT_LOWER}/share_private_information`).label).toBe(
    "私密信息",
  );
  expect(mediaOf(`${OLD_PRODUCT_LOWER}x/share`).label).toBe("应用调用");
  expect(mediaOf("gmail/send_email").label).toBe("应用调用");
});
