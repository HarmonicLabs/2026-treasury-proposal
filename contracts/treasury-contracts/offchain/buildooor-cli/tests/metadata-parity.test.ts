/**
 * Checks that the label-1694 metadata emitted by the buildooor CLI is
 * byte-identical to what the blaze CLI emits — the treasury UI reads it, so
 * the shape (including the 64-byte text chunking) has to match exactly.
 *
 * Run with: bun test ./buildooor-cli/tests/metadata-parity.test.ts
 */

import { describe, expect, test } from "bun:test";
import { toTxMetadata as blazeToTxMetadata } from "../../src/metadata/shared";
import { ETransactionEvent } from "../../src/metadata/types/events";

import metadataJson from "../../metadata.json";
import { toTxMetadatum } from "../metadata/tx-metadata";

function ourCbor(metadata: any): string {
  return Buffer.from(toTxMetadatum(metadata).toCbor()).toString("hex");
}

function blazeCbor(metadata: any): string {
  // blaze wraps the metadatum in a `Metadata` map keyed by 1694
  const meta = blazeToTxMetadata(metadata).metadata()!.get(1694n)!;
  return meta.toCbor().toString();
}

function expectSame(metadata: any) {
  expect(ourCbor(metadata)).toBe(blazeCbor(metadata));
}

const LONG_TEXT =
  "This description is deliberately longer than sixty-four bytes so that it " +
  "gets chunked into a metadatum list, and it also contains a multi-byte " +
  "character — é — near a likely chunk boundary to exercise the split.";

describe("transaction metadata", () => {
  test("short fields", () => {
    expectSame({
      "@context": "https://example.com/context.jsonld",
      hashAlgorithm: "blake2b-256",
      instance: "ad29afeb1b359ee5088d94c4d6d50c4b81b687493c4d603594dca51e",
      txAuthor: "7f0e0f6fb80bbfada6e78876ebdf151b87d93630fd844cebd4e641de",
      body: { event: ETransactionEvent.WITHDRAW, milestones: {} },
    });
  });

  test("long strings are chunked the same way", () => {
    expectSame({
      "@context": "https://example.com/context.jsonld",
      hashAlgorithm: "blake2b-256",
      instance: "ad29afeb1b359ee5088d94c4d6d50c4b81b687493c4d603594dca51e",
      txAuthor: "7f0e0f6fb80bbfada6e78876ebdf151b87d93630fd844cebd4e641de",
      comment: LONG_TEXT,
      body: {
        event: ETransactionEvent.FUND,
        identifier: "milestone-1",
        otherIdentifiers: ["a", "b"],
        label: "A project",
        description: LONG_TEXT,
        vendor: { label: "Some vendor" },
        milestones: [
          { identifier: "m1", label: "First", description: LONG_TEXT },
          { identifier: "m2" },
        ],
      },
    });
  });

  test("nested numbers and bigints", () => {
    expectSame({
      "@context": "https://example.com/context.jsonld",
      hashAlgorithm: "blake2b-256",
      instance: "ad29afeb1b359ee5088d94c4d6d50c4b81b687493c4d603594dca51e",
      txAuthor: "7f0e0f6fb80bbfada6e78876ebdf151b87d93630fd844cebd4e641de",
      body: {
        event: ETransactionEvent.INITIALIZE,
        outputs: {
          0: { identifier: "out-0", label: "First output" },
          1: { identifier: "out-1" },
        },
      },
    });
  });

  test("undefined values are dropped, not encoded", () => {
    expectSame({
      "@context": "https://example.com/context.jsonld",
      hashAlgorithm: "blake2b-256",
      instance: "ad29afeb1b359ee5088d94c4d6d50c4b81b687493c4d603594dca51e",
      txAuthor: "7f0e0f6fb80bbfada6e78876ebdf151b87d93630fd844cebd4e641de",
      comment: undefined,
      body: {
        event: ETransactionEvent.PAUSE,
        milestones: {
          "m-1": { reason: "late", resolution: undefined },
        },
      },
    });
  });

  test("the real publish metadata on disk", () => {
    for (const instance of Object.values(metadataJson as any) as any[]) {
      if (!instance.metadata) continue;
      expectSame(instance.metadata);
    }
  });
});
