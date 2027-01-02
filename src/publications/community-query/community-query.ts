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
    CommunityQueryResultWithoutKey,
    CreateCommunityQueryPublicationOptions
} from "./types.js";
import type { SignerType } from "../../signer/types.js";
import { signCommunityQuery, verifyCommunityQuery } from "../../signer/signatures.js";
import type { CreatePublicationOptions } from "../../types.js";
import type { EncryptedEncoded } from "../../pubsub-messages/types.js";
import { decodeEncrypted, decryptEd25519AesGcmPublicKeyBuffer } from "../../signer/encryption.js";
import { parseCommunityQueryResultWithPKCErrorIfItFails, parseJsonWithPKCErrorIfFails } from "../../schema/schema-util.js";
import { PrivateModQueuePages } from "../../pages/pages.js";
import { COMMUNITY_QUERY_ENCRYPTION_TYPE } from "./schema.js";
import { generatePrivateKey, getPublicKeyFromPrivateKey } from "../../signer/util.js";

// A key pair for one query: the public half goes into the signed query as `encryption`, the private half stays on the
// instance. Never reused, so that an answer can only be the answer to the query that carries its key
export async function newCommunityQueryEncryption(): Promise<{
    encryption: CommunityQueryPubsubMessagePublication["encryption"];
    privateKey: string;
}> {
    const privateKey = await generatePrivateKey();
    return { encryption: { type: COMMUNITY_QUERY_ENCRYPTION_TYPE, publicKey: await getPublicKeyFromPrivateKey(privateKey) }, privateKey };
}

// A read of private community data (issue #717). It travels through the challenge exchange like every publication, so
// the community knows who is asking from the signature and its roles, and it stores nothing. The community answers in
// the challenge verification, encrypted to `encryption.publicKey`, a key made for this one query: `result` is filled in
// only on the instance that made that key, pkc.createCommunityQuery() with the options of a user.
// communityQuery.signer is inherited from Publication
class CommunityQuery extends Publication implements CommunityQueryPubsubMessagePublication {
    query!: CommunityQueryPubsubMessagePublication["query"];
    encryption!: CommunityQueryPubsubMessagePublication["encryption"];
    override signature!: CommunityQueryPubsubMessagePublication["signature"];

    // The answer, once the challenge verification arrived. For the `modQueue` query it is the community's private mod
    // queue: the same class as community.modQueue, and its getPage() decrypts
    result?: PrivateModQueuePages;

    override raw: {
        pubsubMessageToPublish?: CommunityQueryPubsubMessagePublication;
        // The answer as the community sent it, after decrypting it, without the key of the pages. `raw` is part of the
        // query's JSON and the pages are public on IPFS, so the key stays on `result`, in memory only
        queryResult?: CommunityQueryResultWithoutKey;
    } = {};

    // The private half of `encryption.publicKey`. It exists only here, in memory: it is not part of toJSON, it is never
    // sent to an RPC server, and an instance made from a signed query or from JSON does not have it
    _encryptionPrivateKey?: string = undefined;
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
        this.encryption = o.encryption;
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
        this.encryption = props.encryption;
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

    // The community encrypted `queryResult` to `encryption.publicKey`, with its own key: the one that signed the
    // verification, `communityMessagePublicKey`. An instance without the private half cannot read it and is not meant
    // to: an RPC server runs the exchange for a client with a query the client signed, and forwards the answer unread.
    // The key is made for one query, so an answer to an earlier query does not decrypt here
    protected override async _decryptQueryResultAndUpdateProps({
        queryResult,
        communityMessagePublicKey
    }: {
        queryResult: EncryptedEncoded;
        communityMessagePublicKey: Uint8Array;
    }): Promise<void> {
        if (!this._encryptionPrivateKey) {
            this._log("_decryptQueryResultAndUpdateProps: This instance did not make the query's key, leaving the result encrypted");
            return;
        }
        // Who signed the verification is not checked here. A client that runs the exchange itself already verified
        // the verification against the key of the community record it loaded and verified (see
        // _communityChallengeMsgSignerAddress), which for a delegated community is not the community's address. A
        // client of an RPC server holds no record and relies on its server for the answer, as for all it reads
        let decrypted: string;
        try {
            decrypted = await decryptEd25519AesGcmPublicKeyBuffer(
                decodeEncrypted(queryResult),
                this._encryptionPrivateKey,
                communityMessagePublicKey
            );
        } catch (e) {
            throw new PKCError("ERR_FAILED_TO_DECRYPT_COMMUNITY_QUERY_RESULT", { cause: e });
        }
        const result = parseCommunityQueryResultWithPKCErrorIfItFails(parseJsonWithPKCErrorIfFails(decrypted));
        const { key, ...resultWithoutKey } = result;
        this.raw.queryResult = resultWithoutKey;

        this.result = new PrivateModQueuePages({
            pkc: this._pkc,
            log: this._log.child({ namespace: "mod-queue" }),
            community: { publicKey: this.communityPublicKey, name: this.communityName },
            pageCids: result.pageCids ?? {}, // an empty queue is answered without pages
            pages: {},
            key
        });
    }
}

export default CommunityQuery;
