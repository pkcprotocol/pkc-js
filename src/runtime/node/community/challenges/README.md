NOTE: Challenges included with pkc-js are located in ./pkc-js-challenges

#### How to use:

```js
const {getChallengeVerification} = require('./challenges')

// NOTE: publishing challenge pubsub message and waiting for challenge answer message go inside the getChallengeAnswers callback
// because they are sometimes skipped
const getChallengeAnswers = async (challenges) => {
  // ...get challenge answers from user. e.g.:
  // `challenges` is {[challengeIndex: string]: Challenge}, only the challenges that still need an answer
  // step 1. community publishes challenge pubsub message with `challenges` provided in argument of `getChallengeAnswers`
  // step 2. community waits for challenge answer pubsub message with `challengeAnswers` ({[challengeIndex: string]: string}) and then returns `challengeAnswers`
  return challengeAnswers
}

// NOTE: we try to get challenge verification immediately after receiving challenge request
// because some challenges are automatic and skip the challenge message
let challengeVerification
try {
  challengeVerification = await getChallengeVerification(challengeRequest, community, getChallengeAnswers)
}
// getChallengeVerification will throw if one of the getChallenge function throws, which indicates a bug with the challenge script
catch (e) {
  // notify the sub owner that that one of his challenge is misconfigured via an error event
  community.emit('error', e.message)

  // notify the author that his publication wasn't published because the community is misconfigured
  challengeVerification = {
    challengeSuccess: false,
    reason: `One of the community challenges is misconfigured: ${e.message}`
  }
}
```

#### Types:

```javascript
// the challenges a community of the instance can name: the ones included with pkc-js and the ones registered on it
pkc.settings.challenges = {[challengeName: string]: {factory: ChallengeFileFactory, source: 'built-in' | 'registered'}}

// new props 
ChallengeRequestMessage {
  encrypted: Encrypted
  /* ChallengeRequestMessage.encrypted.ciphertext decrypts to JSON {
    publication: Publication
    challengeAnswers?: {[challengeIndex: string]: string} // pre-answers to challenges in community.challenges, keyed by challenge index; a challenge with no key has no pre-answer
    challengeCommentCids?: string[] // some challenges could require including comment cids in other subs, like friendly community karma challenges
  } */
}
Community {
  // challenges is public, part of the IPNS record
  challenges: CommunityChallenge[]
  // settings is private, not part of the IPNS record
  settings: {
    challenges: CommunityChallengeSettings[]
  }
}

// public challenges types
CommunityChallenge { // copy values from private community.settings and publish to community.challenges
  exclude?: Exclude[] // copied from community.settings.challenges.exclude
  description?: string // copied from community.settings.challenges.description
  challenge?: string // copied from ChallengeFile.challenge
  type?: // copied from ChallengeFile.type
}
CommunityChallengeSettings { // the private settings of the challenge (community.settings.challenges)
  path?: string // (only if name is undefined) the path to the challenge js file, used to get the props ChallengeFile {optionInputs, type, getChallenge}
  name?: string // (only if path is undefined) the challengeName from pkc.settings.challenges to identify it
  options?: [optionPropertyName: string]: string // the options to be used to the getChallenge function, all values must be strings for UI ease of use
  exclude?: Exclude[] // singular because it only has to match 1 exclude, the client must know the exclude setting to configure what challengeCommentCids to send
  description?: string // describe in the frontend what kind of challenge the user will receive when publishing
}
ChallengeFile { // the result of the function exported by the challenge file
  optionInputs?: OptionInput[] // the options inputs fields to display to the user
  type: 'image/png' | 'text/plain' | 'chain/<chainTicker>'
  challenge?: string // some challenges can be static and asked before the user publishes, like a password for example
  description?: string // describe what the challenge does to display in the UI
  getChallenge: GetChallengeFunction
}
GetChallengeFunction {
  (args: {challengeRequestMessage: ChallengeRequestMessage, challengeIndex: number, challengeAnswer?: string, community: LocalCommunity, log: Logger, abortSignal?: AbortSignal}): Challenge | ChallengeResult // this challenge's settings are community.settings.challenges[challengeIndex], or the challengeSettings the factory received. challengeAnswer is this challenge's own pre-answer from challengeRequestMessage.challengeAnswers[challengeIndex], undefined if the author sent none. abortSignal is aborted when the community ends the exchange before it is decided (it was edited or stopped): pass it to slow work, what the challenge returns after that is discarded
}
Challenge { // if the result of a challenge can't be optained by getChallenge(), return a challenge
  challenge: string // e.g. '2 + 2'
  verify: async (answer: string): ChallengeResult
  type: 'image/png' | 'text/plain' | 'chain/<chainTicker>'
}
ChallengeResult { // if the result of a challenge can be optained by getChallenge, return the result
  success?: boolean
  error?: string // the reason why the challenge failed, add it to ChallengeVerificationMessage.errors
}
Exclude { // all conditions in Exclude are AND, for OR, use another Exclude item in the Exclude array
  community?: ExcludeCommunity // exclude if author karma (from challengeRequestMessage.challengeCommentCids) in another community is greater or equal
  postScore?: number // exclude if author post score is greater or equal
  postReply?: number // exclude if author reply score is greater or equal
  firstCommentTimestamp?: number // exclude if author account age is greater or equal than now - firstCommentTimestamp
  challenges?: number[] // exclude if all challenges with indexes passed, e.g. challenges: [0, 1] excludes if challenges at index 0 AND 1 passed, plural because has to match all
  publicationType?: ExcludePublicationType // exclude post, reply, vote, etc.
  role?: string[] // exclude challenge if author.role.role = one of the string, singular because it only has to match 1 role
  address?: string[] // exclude challenge if author.address = one of the string, singular because it only has to match 1 address
  rateLimit?: number // exclude if publication per hour is lower than ratelimit
  rateLimitChallengeSuccess?: boolean // only rate limit if the challengeVerification.challengeSuccess === rateLimitChallengeSuccess
}
ExcludePublicationType { // singular because it only has to match 1 publication type
  post?: boolean // exclude challenge if publication is a post
  reply?: boolean // exclude challenge if publication is a reply
  vote?: boolean // exclude challenge if publication is a vote
  commentEdit?: boolean // exclude challenge if publication is a comment edit
  commentModeration?: boolean // exclude challenge if publication is a comment moderation
}
ExcludeCommunity { // singular because it only has to match 1 community
  addresses: string[] // list of community addresses that can be used to exclude, plural because not a condition field like 'role'
  maxCommentCids: number // maximum amount of comment cids that will be fetched to check
  postScore?: number
  postReply?: number
  firstCommentTimestamp?: number // exclude if author account age is greater or equal than now - firstCommentTimestamp
}
OptionInput {
  option: string // option property name, e.g. characterCount
  label: string // option title, e.g. Character Count
  default: string // option default value, e.g. 10
  description?: string // e.g. Amount of characters of the captcha
  placeholder?: string // the value to display if the input field is empty, e.g. 10
  required?: boolean // the option is required, the challenge will throw without it
}
```

#### Ideas:

- interface so that the sub owner can display on publication.author.community the amount paid by the user for payment challenges
- "standard" challenges like "fail" and "evm-contract-call" so that the frontend could calculate the exclude and result of the challenge to see if the author passes it before even publishing
