export interface PushNotification {
  title: string;
  body: string;
  sessionId?: string;
  kind: 'approval' | 'turnEnded';
}

/** Sends push notifications. Real Firebase Cloud Messaging comes later; FakeFcmSender records. */
export interface PushSender {
  send(token: string, notification: PushNotification): Promise<void>;
}

export class FakeFcmSender implements PushSender {
  readonly sent: { token: string; notification: PushNotification }[] = [];

  async send(token: string, notification: PushNotification): Promise<void> {
    this.sent.push({ token, notification });
  }
}
