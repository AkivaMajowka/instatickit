/**
 * The only place encryption contexts are spelled out. A SecretBox ciphertext
 * opens only with the exact context it was sealed with, so ad hoc strings at
 * call sites would eventually disagree and make data unreadable.
 */
export const encryptionContext = {
  instanceSecret: (instanceId: string, secretName: string) =>
    `instance_secret:${instanceId}:${secretName}`,
  providerCredentials: (connectionId: string) => `provider_credentials:${connectionId}`,
} as const;
