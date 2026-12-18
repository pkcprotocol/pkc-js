// The routing cids of the topics of the communities running on a node: what readers find it through (issue #708). Asked on
// every subscribe, on nodes with thousands of communities, so has() is one lookup.
export class HostedTopics {
    private readonly cidsOf = new Map<string, string[]>();
    // How many communities have the topic: nothing stops two from being given the same pubsubTopic
    private readonly counts = new Map<string, number>();

    set(communityAddress: string, topicCids: string[]): void {
        this.delete(communityAddress);
        const unique = [...new Set(topicCids)];
        this.cidsOf.set(communityAddress, unique);
        for (const cid of unique) this.counts.set(cid, (this.counts.get(cid) ?? 0) + 1);
    }

    delete(communityAddress: string): void {
        for (const cid of this.cidsOf.get(communityAddress) ?? []) {
            const count = this.counts.get(cid)! - 1;
            if (count === 0) this.counts.delete(cid);
            else this.counts.set(cid, count);
        }
        this.cidsOf.delete(communityAddress);
    }

    has(topicCid: string): boolean {
        return this.counts.has(topicCid);
    }

    all(): string[] {
        return [...this.counts.keys()];
    }
}
