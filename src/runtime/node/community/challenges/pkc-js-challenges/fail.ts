// the purpose of this challenge is to always fail, can be used with CommunityChallenge.exclude to whitelist users

import type {
    ChallengeFileInput,
    ChallengeInput,
    ChallengeResultInput,
    GetChallengeArgsInput,
    CommunityChallengeSetting
} from "../../../../../community/types.js";

const optionInputs = <NonNullable<ChallengeFileInput["optionInputs"]>>[
    {
        option: "error",
        label: "Error",
        default: `You're not allowed to publish.`,
        description: "The error to display to the author.",
        placeholder: `You're not allowed to publish.`
    }
];

const type: ChallengeInput["type"] = "text/plain";

const description = "A challenge that automatically fails with a custom error message.";

const getChallenge = async ({
    challengeSettings
}: GetChallengeArgsInput & { challengeSettings: CommunityChallengeSetting }): Promise<ChallengeResultInput> => {
    // add a custom error message to display to the author
    const error = challengeSettings?.options?.error;

    // the only way to succeed the 'fail' challenge is to be excluded
    return {
        success: false,
        error: error || `You're not allowed to publish.`
    };
};

function ChallengeFileFactory({ challengeSettings }: { challengeSettings: CommunityChallengeSetting }): ChallengeFileInput {
    // The hooks take no challengeSettings of their own (issue #650): each reads this entry through the closure,
    // so an exchange keeps the entry it was loaded with even if settings.challenges is edited meanwhile.
    return {
        getChallenge: (args) => getChallenge({ ...args, challengeSettings }),
        optionInputs,
        type,
        description
    };
}

export default ChallengeFileFactory;
