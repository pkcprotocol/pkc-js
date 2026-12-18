import { describe, expect, it } from "vitest";
import { HostedTopics } from "../../../dist/node/helia/hosted-topics.js";

describe("HostedTopics", () => {
    it("knows a topic while any community has it, through repeats, changes and stops", () => {
        const topics = new HostedTopics();
        topics.set("a", ["shared", "a1", "a1"]);
        topics.set("b", ["shared"]);
        topics.set("a", ["shared", "a2"]); // announced again every hour, possibly with another topic
        expect(topics.all().sort()).toEqual(["a2", "shared"]);
        topics.delete("a");
        topics.delete("a");
        expect([topics.has("shared"), topics.has("a2")]).toEqual([true, false]);
        topics.delete("b");
        topics.delete("never hosted");
        expect(topics.all()).toEqual([]);
    });
});
