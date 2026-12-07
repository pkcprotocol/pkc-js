import { describe, it, expect } from "vitest";
import validCommentUpdateFixture from "../../../fixtures/signatures/comment/commentUpdate/valid_comment_update.json" with { type: "json" };
import {
    CommentUpdateSchema,
    CommentUpdateSignedPropertyNames,
    CommentUpdateChallengeReservedFieldNames
} from "../../../../dist/node/publications/comment/schema.js";
import { parseCommentUpdateSchemaWithPKCErrorIfItFails } from "../../../../dist/node/schema/schema-util.js";

// `pseudonymityAuthorTag` is no longer a CommentUpdate field (issue #661). A community that has not
// upgraded yet still signs it into its updates, so a reader must keep accepting it, as it accepts any
// other key it does not know.
describe("pseudonymityAuthorTag is not a CommentUpdate field (issue #661)", () => {
    it("the schema, the signed property names and the challenge reserved names do not list it", () => {
        expect(Object.keys(CommentUpdateSchema.shape)).to.not.include("pseudonymityAuthorTag");
        expect([...CommentUpdateSignedPropertyNames]).to.not.include("pseudonymityAuthorTag");
        expect([...CommentUpdateChallengeReservedFieldNames]).to.not.include("pseudonymityAuthorTag");
    });

    it("a reader parses a CommentUpdate that still carries a tag, whatever the tag looks like", () => {
        for (const tag of ["nBUe3DGZKQ8fBcP6YGnpRQ", "not 22 base64 characters"]) {
            const update = { ...validCommentUpdateFixture, pseudonymityAuthorTag: tag };
            const parsed: Record<string, unknown> = parseCommentUpdateSchemaWithPKCErrorIfItFails(update);
            expect(parsed.pseudonymityAuthorTag, `tag "${tag}"`).to.equal(tag);
        }
    });
});
