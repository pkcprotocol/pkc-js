// Before publication.js: Publication and Comment import each other, and Comment extends Publication at the top level,
// so whichever module is the entry must reach comment.js first for this file to load when imported on its own
// (verify:module-import-order, issue #295)
import "../comment/comment.js";
import Publication from "../publication.js";
import type { PublicationTypeName } from "../../types.js";
import { PKC } from "../../pkc/pkc.js";
import { hideClassPrivateProps } from "../../util.js";
import { PKCError } from "../../pkc-error.js";
import type {
    CommunityQueryPublicationOptionsToSign,
    CommunityQueryPubsubMessagePublication,
    CommunityQueryResultWire,
    CreateCommunityQueryPublicationOptions
} from "./types.js";
import type { SignerType } from "../../signer/types.js";
import { signCommunityQuery, verifyCommunityQuery } from "../../signer/signatures.js";
import type { CreatePublicationOptions } from "../../types.js";
import type { EncryptedEncoded } from "../../pubsub-messages/types.js";
import { decodeEncrypted, decryptEd25519AesGcmPublicKeyBuffer } from "../../signer/encryption.js";
import { parseCommunityQueryResultWithPKCErrorIfItFails, parseJsonWithPKCErrorIfFails } from "../../schema/schema-util.js";
import { PrivateModQueuePages } from "../../pages/pages.js";

// A read of private community data (issue #717). It travels through the challenge exchange like every publication, so
// the community knows who is asking from the signature and its roles, and it stores nothing. The community answers in
// the challenge verification, encrypted to the key that signed this query: `result` is filled in only on an instance
// that holds that signer. communityQuery.signer is inherited from Publication
class CommunityQuery extends Publication implements CommunityQueryPubsubMessagePublication {
    query!: CommunityQueryPubsubMessagePublication["query"];
    override signature!: CommunityQueryPubsubMessagePublication["signature"];

    // The answer, once the challenge verification arrived. For the `modQueue` query it is the community's private mod
    // queue: the same class as community.modQueue, and its getPage() decrypts
    result?: PrivateModQueuePages;

    override raw: {
        pubsubMessageToPublish?: CommunityQueryPubsubMessagePublication;
        // The answer as the community sent it, after decrypting it with the signer
        queryResult?: CommunityQueryResultWire;
    } = {};
    override challengeRequest?: CreateCommunityQueryPublicationOptions["challengeRequest"];

    protected override _logNamespace(): string {
        return "pkc-js:community-query";
    }

    constructor(pkc: PKC) {
        super(pkc);

        // public method should be bound
        this.publish = this.publish.bind(this);

        hideClassPrivateProps(this);
    }

    override _initUnsignedLocalProps<
        T extends {
            signer: SignerType;
            communityAddress: string;
            timestamp: number;
            protocolVersion: string;
            author?: Record<string, unknown>;
        }
    >(opts: { unsignedOptions: T; challengeRequest?: CreatePublicationOptions["challengeRequest"] }) {
        super._initUnsignedLocalProps(opts);
        const o = opts.unsignedOptions as unknown as CommunityQueryPublicationOptionsToSign;
        this.query = o.query;
    }

    _initLocalProps(props: {
        communityQuery: CommunityQueryPubsubMessagePublication;
        signer?: SignerType;
        challengeRequest?: CreateCommunityQueryPublicationOptions["challengeRequest"];
    }): void {
        this._initRemoteProps(props.communityQuery);
        this.challengeRequest = props.challengeRequest;
        this.signer = props.signer;
    }

    protected override async _signPublicationOptionsToPublish(
        cleanedPublication: unknown
    ): Promise<CommunityQueryPubsubMessagePublication["signature"]> {
        return signCommunityQuery({
            communityQuery: cleanedPublication as CommunityQueryPublicationOptionsToSign,
            pkc: this._pkc,
            log: this._log
        });
    }

    _initRemoteProps(props: CommunityQueryPubsubMessagePublication): void {
        super._initBaseRemoteProps(props);
        this.query = props.query;
        this.raw.pubsubMessageToPublish = props;
    }

    override getType(): PublicationTypeName {
        return "communityQuery";
    }

    protected override async _validateSignatureHook() {
        const communityQueryObj = JSON.parse(JSON.stringify(this.raw.pubsubMessageToPublish!)); // Stringified here to simulate a message sent through IPNS/PUBSUB
        const signatureValidity = await verifyCommunityQuery({
            communityQuery: communityQueryObj,
            resolveAuthorNames: this._pkc.resolveAuthorNames,
            clientsManager: this._clientsManager
        });
        if (!signatureValidity.valid) throw new PKCError("ERR_SIGNATURE_IS_INVALID", { signatureValidity });
    }

    // The community encrypted `queryResult` to the key that signed this query, with its own key: the one that signed the
    // verification, `communityMessagePublicKey`. An instance without the signer cannot read it and is not meant to: an
    // RPC server runs the exchange for a client with a query the client signed, and forwards the answer unread
    protected override async _decryptQueryResultAndUpdateProps({
        queryResult,
        communityMessagePublicKey
    }: {
        queryResult: EncryptedEncoded;
        communityMessagePublicKey: Uint8Array;
    }): Promise<void> {
        if (!this.signer?.privateKey) {
            this._log("_decryptQueryResultAndUpdateProps: This instance has no signer, leaving the query result encrypted");
            return;
        }
        let decrypted: string;
        try {
            decrypted = await decryptEd25519AesGcmPublicKeyBuffer(
                decodeEncrypted(queryResult),
                this.signer.privateKey,
                communityMessagePublicKey
            );
        } catch (e) {
            throw new PKCError("ERR_FAILED_TO_DECRYPT_COMMUNITY_QUERY_RESULT", { cause: e });
        }
        const result = parseCommunityQueryResultWithPKCErrorIfItFails(parseJsonWithPKCErrorIfFails(decrypted));
        this.raw.queryResult = result;

        this.result = new PrivateModQueuePages({
            pkc: this._pkc,
            log: this._log.child({ namespace: "mod-queue" }),
            community: { publicKey: this.communityPublicKey, name: this.communityName },
            pageCids: result.pageCids ?? {}, // an empty queue is answered without pages
            pages: {},
            key: result.key
        });
    }
}

export default CommunityQuery;
