import type {
    ChallengeFileInput,
    ChallengeInput,
    ChallengeResultInput,
    GetChallengeArgsInput,
    CommunityChallengeSetting
} from "../../../../../community/types.js";

const optionInputs = <NonNullable<ChallengeFileInput["optionInputs"]>>[
    {
        option: "question",
        label: "Question",
        default: "",
        description: "The question to answer.",
        placeholder: ""
    },
    {
        option: "answer",
        label: "Answer",
        default: "",
        description: "The answer to the question.",
        placeholder: "",
        required: true
    }
];

const type: ChallengeInput["type"] = "text/plain";

const description = `Ask a question, like 'What is the password?'`;

const getChallenge = async ({
    challengeSettings,
    challengeAnswer
}: GetChallengeArgsInput & { challengeSettings: CommunityChallengeSetting }): Promise<ChallengeInput | ChallengeResultInput> => {
    if (!challengeSettings?.options?.question) throw Error("No option question");
    let answer = challengeSettings?.options?.answer;
    if (!answer) {
        throw Error("no option answer");
    }

    // use the answer preincluded in the challenge request when possible

    // the author didn't preinclude his answer, so send him a pubsub challenge message
    if (challengeAnswer === undefined) {
        return {
            challenge: challengeSettings?.options?.question,
            verify: async (_answer: string): Promise<ChallengeResultInput> => {
                if (_answer === answer)
                    return {
                        success: true
                    };
                return {
                    success: false,
                    error: "Wrong answer."
                };
            },
            type
        };
    }

    // the author did preinclude his answer, but it's wrong, so send him a failed challenge verification
    if (challengeAnswer !== answer) {
        return {
            success: false,
            error: "Wrong answer."
        };
    }

    // the author did preinclude his answer, and it's correct, so send him a success challenge verification
    return {
        success: true
    };
};

// `answer` is a secret rather than merely private: publishing it lets anyone read the record and answer the
// challenge, so the challenge stops filtering anything. That is never a legitimate owner choice, so it is a
// veto rather than a warning. See docs/protocol/challenge-authoring.md.
const validateChallengeSettings = ({ challengeSettings }: { challengeSettings: CommunityChallengeSetting }): void => {
    if (challengeSettings.publicOptions?.includes("answer"))
        throw new Error("answer cannot be listed in publicOptions: publishing the answer means anyone can pass the challenge");
};

function ChallengeFileFactory({ challengeSettings }: { challengeSettings: CommunityChallengeSetting }): ChallengeFileInput {
    // some challenges can prepublish the challenge so that it can be preanswered
    // in the challengeRequestMessage
    const question = challengeSettings?.options?.question;
    const challenge = question;

    // The hooks take no challengeSettings of their own (issue #650): each reads this entry through the closure,
    // so an exchange keeps the entry it was loaded with even if settings.challenges is edited meanwhile.
    return {
        getChallenge: (args) => getChallenge({ ...args, challengeSettings }),
        optionInputs,
        type,
        challenge,
        description,
        validateChallengeSettings: () => validateChallengeSettings({ challengeSettings })
    };
}

export default ChallengeFileFactory;
