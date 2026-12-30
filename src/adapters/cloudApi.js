'use strict';

const {
  IAMClient,
  paginateListUsers,
  ListAccessKeysCommand,
  UpdateAccessKeyCommand,
} = require('@aws-sdk/client-iam');
const {
  EC2Client,
  DescribeInstancesCommand,
  StopInstancesCommand,
  DescribeVolumesCommand,
  CreateSnapshotCommand,
} = require('@aws-sdk/client-ec2');

const DEFAULT_ENDPOINT = 'http://127.0.0.1:5000';
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost']);
const REGION = 'us-east-1';

// Kredensial palsu. Moto tidak memvalidasinya, dan nilai ini tidak berguna di AWS sungguhan.
const DUMMY_CREDENTIALS = { accessKeyId: 'testing', secretAccessKey: 'testing' };

function assertLocalEndpoint(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Endpoint cloud ditolak: protokol "${url.protocol}" tidak didukung`);
  }
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    throw new Error(
      `Endpoint cloud ditolak: "${url.hostname}" bukan localhost. Hanya emulator lokal yang diizinkan.`
    );
  }
  return url.toString().replace(/\/$/, '');
}

function tagsToObject(tags = []) {
  return Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
}

function createCloudApi({ endpoint = process.env.CLOUD_ENDPOINT || DEFAULT_ENDPOINT } = {}) {
  const base = assertLocalEndpoint(endpoint);
  const config = { region: REGION, endpoint: base, credentials: DUMMY_CREDENTIALS };
  const iam = new IAMClient(config);
  const ec2 = new EC2Client(config);

  return {
    endpoint: base,

    async listUsers() {
      const names = [];
      for await (const page of paginateListUsers({ client: iam }, {})) names.push(...(page.Users || []).map((u) => u.UserName));
      return names;
    },

    async listAccessKeys(userName) {
      const res = await iam.send(new ListAccessKeysCommand({ UserName: userName }));
      return (res.AccessKeyMetadata || []).map((k) => ({
        accessKeyId: k.AccessKeyId,
        status: k.Status,
      }));
    },

    async deactivateAccessKey(userName, accessKeyId) {
      await iam.send(
        new UpdateAccessKeyCommand({ UserName: userName, AccessKeyId: accessKeyId, Status: 'Inactive' })
      );
    },

    async describeInstances(filters = []) {
      const res = await ec2.send(new DescribeInstancesCommand({ Filters: filters }));
      return (res.Reservations || [])
        .flatMap((r) => r.Instances || [])
        .map((i) => ({
          instanceId: i.InstanceId,
          state: i.State?.Name,
          tags: tagsToObject(i.Tags),
        }));
    },

    async stopInstances(instanceIds) {
      const res = await ec2.send(new StopInstancesCommand({ InstanceIds: instanceIds }));
      return (res.StoppingInstances || []).map((s) => ({
        instanceId: s.InstanceId,
        previousState: s.PreviousState?.Name,
        currentState: s.CurrentState?.Name,
      }));
    },

    async snapshotInstanceVolumes(instanceId, description = 'guardian snapshot') {
      const vols = await ec2.send(
        new DescribeVolumesCommand({
          Filters: [{ Name: 'attachment.instance-id', Values: [instanceId] }],
        })
      );
      const snapshotIds = [];
      for (const v of vols.Volumes || []) {
        const snap = await ec2.send(
          new CreateSnapshotCommand({ VolumeId: v.VolumeId, Description: description })
        );
        snapshotIds.push(snap.SnapshotId);
      }
      return snapshotIds;
    },
  };
}

module.exports = { createCloudApi, assertLocalEndpoint };