import api from './client';

export type ChannelKind = 'EMAIL' | 'SLACK';
export interface MailServer { host: string; port: number; security: 'tls' | 'starttls' | 'none'; user: string | null; from: string }
export interface AlertChannel { kind: ChannelKind; enabled: boolean; includeDetails: boolean; mail: MailServer | null; hasSecret: boolean; hasAppToken: boolean; lastError: string | null; updatedAt: string }
export interface MyAlerts { email: boolean; slack: boolean; types: string[]; afterMinutes: number; available: ChannelKind[]; slackButtons: boolean }

export const listChannels = async (): Promise<AlertChannel[]> => (await api.get('/alerts/channels')).data.data;
export const saveChannel = async (kind: ChannelKind, input: { enabled?: boolean; includeDetails?: boolean; secret?: string; appToken?: string | null; mail?: MailServer }): Promise<AlertChannel> => (await api.put(`/alerts/channels/${kind.toLowerCase()}`, input)).data.data;
export const removeChannel = async (kind: ChannelKind): Promise<void> => { await api.delete(`/alerts/channels/${kind.toLowerCase()}`); };
export const testChannel = async (kind: ChannelKind): Promise<{ sentTo: string }> => (await api.post(`/alerts/channels/${kind.toLowerCase()}/test`)).data.data;
export const getMyAlerts = async (): Promise<MyAlerts> => (await api.get('/alerts/me')).data.data;
export const saveMyAlerts = async (input: Pick<MyAlerts, 'email' | 'slack' | 'types' | 'afterMinutes'>): Promise<MyAlerts> => (await api.put('/alerts/me', input)).data.data;
