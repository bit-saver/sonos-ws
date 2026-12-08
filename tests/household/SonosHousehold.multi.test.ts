// Household behavior that depends on WHICH speaker's socket a command or event
// uses. Unlike SonosHousehold.test.ts, every SonosConnection here is its own
// mock, keyed by host, so a test can see which socket carried what.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SonosHousehold } from '../../src/household/SonosHousehold.js';
import type { SonosHouseholdOptions } from '../../src/household/SonosHousehold.js';
import type { GroupsResponse } from '../../src/types/groups.js';
import { ConnectionError } from '../../src/errors/ConnectionError.js';
import { CommandError } from '../../src/errors/CommandError.js';
import { ErrorCode } from '../../src/types/errors.js';

const instances: any[] = [];
let topology: GroupsResponse;
// Hosts whose subscribe commands never get an answer, like an offline speaker's.
const unansweredSubscribes = new Set<string>();
// Hosts whose connect() fails: 'refused' reports it on 'error' first, as the real connection does; 'closed' is a
// close before open, which rejects without an 'error'.
const failingConnects = new Map<string, 'refused' | 'closed'>();

vi.mock('../../src/client/SonosConnection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/client/SonosConnection.js')>()),
  SonosConnection: vi.fn((opts: any) => {
    const listeners = new Map<string, Function[]>();
    const inst: any = {
      host: opts.host,
      opts,
      state: 'disconnected',
      on(event: string, handler: Function) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event)!.push(handler);
        return inst;
      },
      off() { return inst; },
      async connect() {
        const failure = failingConnects.get(inst.host);
        if (failure === 'refused') {
          const err = new ConnectionError(ErrorCode.CONNECTION_FAILED, 'Failed to connect: ECONNREFUSED');
          for (const h of listeners.get('error') ?? []) h(err);
          throw err;
        }
        if (failure === 'closed') {
          throw new ConnectionError(ErrorCode.CONNECTION_LOST, 'Connection closed before open: 1006 ');
        }
        inst.state = 'connected';
        for (const h of listeners.get('connected') ?? []) h();
      },
      async disconnect() { inst.state = 'disconnected'; },
      send: vi.fn(async (request: any) => {
        const [headers] = request;
        if (headers.command === 'getGroups') return [{ householdId: 'HH_1', success: true }, topology];
        if (headers.command === 'subscribe' && unansweredSubscribes.has(inst.host)) return new Promise(() => {});
        return [{ success: true }, {}];
      }),
      _listeners: listeners,
      _emit(event: string, ...args: unknown[]) {
        for (const h of [...(listeners.get(event) ?? [])]) h(...args);
      },
    };
    instances.push(inst);
    return inst;
  }),
}));

const PRIMARY = '10.0.0.1';
const OFFICE_IP = '10.0.0.2';
const BED_IP = '10.0.0.3';
const KITCHEN_IP = '10.0.0.4';

const ARC = {
  id: 'RINCON_ARC', name: 'Arc', capabilities: ['HT_PLAYBACK'],
  websocketUrl: `wss://${PRIMARY}:1443/websocket/api`,
};
const OFFICE = {
  id: 'RINCON_OFFICE', name: 'Office', capabilities: ['HT_PLAYBACK'],
  websocketUrl: `wss://${OFFICE_IP}:1443/websocket/api`,
};
const BED = {
  id: 'RINCON_BED', name: 'Bedroom', capabilities: ['HT_PLAYBACK'],
  websocketUrl: `wss://${BED_IP}:1443/websocket/api`,
};
const KITCHEN = {
  id: 'RINCON_KITCHEN', name: 'Kitchen', capabilities: ['HT_PLAYBACK'],
  websocketUrl: `wss://${KITCHEN_IP}:1443/websocket/api`,
};

const solo = {
  groups: [
    { id: 'G_ARC', name: 'Arc', coordinatorId: 'RINCON_ARC', playerIds: ['RINCON_ARC'] },
    { id: 'G_OFF', name: 'Office', coordinatorId: 'RINCON_OFFICE', playerIds: ['RINCON_OFFICE'] },
    { id: 'G_BED', name: 'Bedroom', coordinatorId: 'RINCON_BED', playerIds: ['RINCON_BED'] },
  ],
  players: [ARC, OFFICE, BED],
} as GroupsResponse;

const officeUnderBedroom = {
  groups: [
    { id: 'G_ARC', name: 'Arc', coordinatorId: 'RINCON_ARC', playerIds: ['RINCON_ARC'] },
    { id: 'G_BED', name: 'Bedroom + 1', coordinatorId: 'RINCON_BED', playerIds: ['RINCON_BED', 'RINCON_OFFICE'] },
  ],
  players: [ARC, OFFICE, BED],
} as GroupsResponse;

const withKitchen = {
  groups: [
    ...solo.groups,
    { id: 'G_KIT', name: 'Kitchen', coordinatorId: 'RINCON_KITCHEN', playerIds: ['RINCON_KITCHEN'] },
  ],
  players: [ARC, OFFICE, BED, KITCHEN],
} as GroupsResponse;

const socket = (host: string) => {
  const found = instances.find((i) => i.host === host);
  if (!found) throw new Error(`no socket for ${host}`);
  return found;
};

/** Fires every 'connected' listener on a host's socket and waits for all their runs. */
const fireConnected = async (host: string) => {
  await Promise.all(socket(host)._listeners.get('connected').map((h: () => unknown) => h()));
};

/** Headers of every command sent through any socket a host has had, optionally filtered. */
const sentVia = (host: string, namespace?: string, command?: string) => {
  socket(host); // an unknown host throws
  return instances
    .filter((i) => i.host === host)
    .flatMap((i) => i.send.mock.calls.map(([req]: any) => req[0]))
    .filter((h: any) => (!namespace || h.namespace === namespace) && (!command || h.command === command));
};

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

async function connectedHousehold(
  start: GroupsResponse,
  options: Partial<SonosHouseholdOptions> = {},
): Promise<SonosHousehold> {
  instances.length = 0;
  topology = start;
  const household = new SonosHousehold({ host: PRIMARY, ...options });
  await household.connect();
  return household;
}

describe('routing group-level commands', () => {
  it("sends a grouped non-coordinator's playback through the coordinator's socket", async () => {
    const household = await connectedHousehold(officeUnderBedroom);

    await household.player('Office').playback.pause();

    expect(sentVia(OFFICE_IP, 'playback:1', 'pause')).toHaveLength(0);
    expect(sentVia(BED_IP, 'playback:1', 'pause')).toEqual([
      expect.objectContaining({ groupId: 'G_BED', playerId: 'RINCON_OFFICE' }),
    ]);
  });

  it('routes a player discovered after setup through its coordinator too', async () => {
    const household = await connectedHousehold(solo);
    topology = {
      groups: [
        ...solo.groups.filter((g) => g.id !== 'G_BED'),
        { id: 'G_BED', name: 'Bedroom + 1', coordinatorId: 'RINCON_BED', playerIds: ['RINCON_BED', 'RINCON_KITCHEN'] },
      ],
      players: [ARC, OFFICE, BED, KITCHEN],
    } as GroupsResponse;

    await household.refreshTopology();
    await household.player('Kitchen').playback.pause();

    expect(sentVia(PRIMARY, 'playback:1', 'pause')).toHaveLength(0);
    expect(sentVia(BED_IP, 'playback:1', 'pause')).toEqual([
      expect.objectContaining({ groupId: 'G_BED', playerId: 'RINCON_KITCHEN' }),
    ]);
  });
});

describe('events from every socket', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers an event from a speaker's own socket, tagged with its group", async () => {
    const household = await connectedHousehold(officeUnderBedroom);
    const heard: unknown[][] = [];
    household.on('volumeChanged', (...args) => heard.push(args));

    socket(BED_IP)._emit('message', [
      { namespace: 'groupVolume:1', type: 'groupVolume', groupId: 'G_BED' },
      { _objectType: 'groupVolume', volume: 30, muted: false, fixed: false },
    ]);

    expect(heard).toEqual([[
      { _objectType: 'groupVolume', volume: 30, muted: false, fixed: false },
      { groupId: 'G_BED' },
    ]]);
  });

  it('tags a player-level event from the primary with its player', async () => {
    const household = await connectedHousehold(solo);
    const heard: unknown[][] = [];
    household.on('playerVolumeChanged', (...args) => heard.push(args));

    socket(PRIMARY)._emit('message', [
      { namespace: 'playerVolume:1', type: 'playerVolume', playerId: 'RINCON_ARC' },
      { _objectType: 'playerVolume', volume: 12, muted: false, fixed: false },
    ]);

    expect(heard[0]?.[1]).toEqual({ playerId: 'RINCON_ARC' });
  });

  it('turns coordinator changes reported by several sockets into one topology read', async () => {
    const household = await connectedHousehold(solo);
    vi.useFakeTimers();
    const reads = () => sentVia(PRIMARY, 'groups:1', 'getGroups').filter((h: any) => h.householdId).length;
    const before = reads();
    const changed = [
      { namespace: 'global', type: 'groupCoordinatorChanged', groupId: 'G_OFF' },
      { _objectType: 'groupCoordinatorChanged', groupStatus: 'GROUP_STATUS_GONE' },
    ];

    socket(OFFICE_IP)._emit('message', changed);
    socket(BED_IP)._emit('message', changed);
    await vi.advanceTimersByTimeAsync(300);

    expect(reads()).toBe(before + 1);
    void household;
  });
});

describe('subscription upkeep', () => {
  const wantedOn = (host: string, namespace: string, extra: Record<string, string>) =>
    sentVia(host, namespace, 'subscribe').filter((h: any) => Object.entries(extra).every(([k, v]) => h[k] === v)).length;

  it("re-subscribes a moved player's group events on its new coordinator's socket", async () => {
    const household = await connectedHousehold(solo);

    topology = officeUnderBedroom;
    await household.refreshTopology();
    await vi.waitFor(() =>
      expect(wantedOn(BED_IP, 'playback:1', { groupId: 'G_BED', playerId: 'RINCON_OFFICE' })).toBe(1));

    // Office leaves and comes back under a new group ID, as it does live.
    topology = {
      ...solo,
      groups: solo.groups.map((g) => (g.id === 'G_OFF' ? { ...g, id: 'G_OFF_2' } : g)),
    } as GroupsResponse;
    await household.refreshTopology();
    await vi.waitFor(() =>
      expect(wantedOn(OFFICE_IP, 'playback:1', { groupId: 'G_OFF_2', playerId: 'RINCON_OFFICE' })).toBe(1));
  });

  it('does not re-send when only playback state changed', async () => {
    const household = await connectedHousehold(solo);
    const subscribes = () => instances.reduce((n, i) => n + i.send.mock.calls.filter(([r]: any) => r[0].command === 'subscribe').length, 0);
    const before = subscribes();

    topology = {
      ...solo,
      groups: solo.groups.map((g) => ({ ...g, playbackState: 'PLAYBACK_STATE_PLAYING' })),
    } as GroupsResponse;
    await household.refreshTopology();
    for (let i = 0; i < 30; i++) await Promise.resolve();

    expect(subscribes()).toBe(before);
  });

  it("restores a speaker's subscriptions when its own socket reconnects", async () => {
    await connectedHousehold(solo);
    const before = wantedOn(OFFICE_IP, 'homeTheater:1', { playerId: 'RINCON_OFFICE' });

    socket(OFFICE_IP)._emit('connected');

    await vi.waitFor(() =>
      expect(wantedOn(OFFICE_IP, 'homeTheater:1', { playerId: 'RINCON_OFFICE' })).toBe(before + 1));
  });

  it('a primary reconnect re-sends what is wanted, and only that', async () => {
    const household = await connectedHousehold(solo);
    await household.player('Arc').volume.subscribe();

    await fireConnected(PRIMARY);

    expect(wantedOn(PRIMARY, 'playerVolume:1', { playerId: 'RINCON_ARC' })).toBe(2);
    expect(sentVia(OFFICE_IP, 'playerVolume:1', 'subscribe')).toHaveLength(0);
    expect(sentVia(BED_IP, 'playerVolume:1', 'subscribe')).toHaveLength(0);
  });

  it("sends a new speaker's player-level subscriptions on its own socket and re-sends them there", async () => {
    const household = await connectedHousehold(solo);
    topology = withKitchen;
    await household.refreshTopology();

    await household.player('Kitchen').volume.subscribe();
    socket(KITCHEN_IP)._emit('connected');

    await vi.waitFor(() => expect(wantedOn(KITCHEN_IP, 'playerVolume:1', { playerId: 'RINCON_KITCHEN' })).toBe(2));
    expect(wantedOn(PRIMARY, 'playerVolume:1', { playerId: 'RINCON_KITCHEN' })).toBe(0);
  });

  it.each([
    { why: 'only because the coordinator is moving', level: 'debug', code: () => 'groupCoordinatorChanged' },
    { why: 'for another reason', level: 'warn', code: () => 'ERROR_COMMAND_FAILED' },
    {
      why: 'partly for another reason',
      level: 'warn',
      code: (namespace: string) => (namespace === 'groupVolume:1' ? 'groupCoordinatorChanged' : 'ERROR_COMMAND_FAILED'),
    },
  ] as const)('logs a re-send Sonos refuses $why at $level', async ({ level, code }) => {
    const log = logger();
    await connectedHousehold(solo, { logger: log });
    socket(OFFICE_IP).send.mockImplementation(async ([headers]: any) => {
      if (headers.command === 'subscribe') throw new CommandError(code(headers.namespace), 'refused');
      return [{ success: true }, {}];
    });

    socket(OFFICE_IP)._emit('connected');

    const logged = (at: 'debug' | 'warn') =>
      log[at].mock.calls.some((call: unknown[]) => call[0] === 'Failed to restore event subscriptions for Office');
    await vi.waitFor(() => expect(logged(level)).toBe(true));
    expect(logged(level === 'debug' ? 'warn' : 'debug')).toBe(false);
  });

  it('re-sends on the next topology read after a mid-move refusal, even with membership unchanged', async () => {
    const log = logger();
    const household = await connectedHousehold(solo, { logger: log });
    let moving = true;
    socket(OFFICE_IP).send.mockImplementation(async ([headers]: any) => {
      if (moving && headers.command === 'subscribe') throw new CommandError('groupCoordinatorChanged', 'refused');
      return [{ success: true }, {}];
    });

    socket(OFFICE_IP)._emit('connected');
    await vi.waitFor(() =>
      expect(log.debug).toHaveBeenCalledWith('Failed to restore event subscriptions for Office', expect.anything()));
    moving = false;
    const before = sentVia(OFFICE_IP, 'homeTheater:1', 'subscribe').length;

    await household.refreshTopology();

    await vi.waitFor(() => expect(sentVia(OFFICE_IP, 'homeTheater:1', 'subscribe').length).toBeGreaterThan(before));
  });
});

describe('a speaker leaving or joining the household', () => {
  const withoutBedroom = {
    groups: solo.groups.filter((g) => g.id !== 'G_BED'),
    players: [ARC, OFFICE],
  } as GroupsResponse;
  const lines = (log: ReturnType<typeof logger>, level: 'info' | 'warn') =>
    log[level].mock.calls.map((call: unknown[]) => String(call[0])).filter((line: string) => line.includes('Bedroom'));

  it('warns once when Sonos stops listing a speaker, and logs its return at info', async () => {
    const log = logger();
    const household = await connectedHousehold(solo, { logger: log });

    topology = withoutBedroom;
    await household.refreshTopology();
    await household.refreshTopology();
    topology = solo;
    await household.refreshTopology();

    expect(lines(log, 'warn')).toEqual(['Bedroom left the household: Sonos no longer lists it']);
    const joined = lines(log, 'info').filter((line: string) => line.includes('joined'));
    expect(joined).toEqual(['Bedroom joined the household']);
  });
});

describe('adopting a speaker discovered after setup', () => {
  const diagnostics = ['groupVolume:1', 'playback:1', 'homeTheater:1'];
  const kitchenDiagnosticsVia = (host: string) => diagnostics.map((namespace) =>
    sentVia(host, namespace, 'subscribe').some((h: any) => h.groupId === 'G_KIT' || h.playerId === 'RINCON_KITCHEN'));

  it('opens its own socket and declares its diagnostics there', async () => {
    const household = await connectedHousehold(solo);

    topology = withKitchen;
    await household.refreshTopology();

    expect(socket(KITCHEN_IP).state).toBe('connected');
    await vi.waitFor(() => expect(kitchenDiagnosticsVia(KITCHEN_IP)).toEqual([true, true, true]));
  });

  it("points a returning speaker's new handle at the socket it kept", async () => {
    const household = await connectedHousehold(solo);
    topology = withKitchen;
    await household.refreshTopology();
    topology = solo;
    await household.refreshTopology();
    topology = withKitchen;
    await household.refreshTopology();

    await household.player('Kitchen').volume.subscribe();

    expect(sentVia(KITCHEN_IP, 'playerVolume:1', 'subscribe')).toEqual([
      expect.objectContaining({ playerId: 'RINCON_KITCHEN' }),
    ]);
    expect(sentVia(PRIMARY, 'playerVolume:1', 'subscribe').filter((h: any) => h.playerId === 'RINCON_KITCHEN'))
      .toHaveLength(0);
    expect(instances.filter((i) => i.host === KITCHEN_IP)).toHaveLength(1);
  });

  it('declares its diagnostics but opens no socket under autoConnect: false', async () => {
    const household = await connectedHousehold(solo, { autoConnect: false });

    topology = withKitchen;
    await household.refreshTopology();

    await vi.waitFor(() => expect(kitchenDiagnosticsVia(PRIMARY)).toEqual([true, true, true]));
    expect(instances.map((i) => i.host)).toEqual([PRIMARY]);
  });

  it('opens no speaker socket on a primary reconnect under autoConnect: false', async () => {
    await connectedHousehold(solo, { autoConnect: false });

    await fireConnected(PRIMARY);

    expect(instances.map((i) => i.host)).toEqual([PRIMARY]);
  });

  it('adopts nothing from a topology read that lands once disconnect() has begun', async () => {
    const household = await connectedHousehold(solo);
    topology = withKitchen;

    const read = household.refreshTopology();
    await household.disconnect();
    await read;

    expect(instances.some((i) => i.host === KITCHEN_IP)).toBe(false);
  });
});

describe('diagnostic subscriptions', () => {
  it('connect() does not wait on a speaker whose subscribes never answer, and still subscribes the rest', async () => {
    unansweredSubscribes.add(OFFICE_IP);
    try {
      const timeout = new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error('connect() waited on diagnostics')), 1000));
      await expect(Promise.race([connectedHousehold(solo), timeout])).resolves.toBeInstanceOf(SonosHousehold);

      const diagnostics = ['groupVolume:1', 'playback:1', 'homeTheater:1'];
      for (const host of [PRIMARY, OFFICE_IP, BED_IP]) {
        expect(diagnostics.map((namespace) => sentVia(host, namespace, 'subscribe').length)).toEqual([1, 1, 1]);
      }
    } finally {
      unansweredSubscribes.delete(OFFICE_IP);
    }
  });

  it('declares the home theater diagnostic only for a home theater player', async () => {
    await connectedHousehold({
      ...solo,
      players: [
        { ...ARC, capabilities: ['PLAYBACK', 'HT_PLAYBACK'] },
        { ...OFFICE, capabilities: ['PLAYBACK'] },
        { ...BED, capabilities: ['PLAYBACK'] },
      ],
    } as GroupsResponse);

    const counts = (host: string) =>
      ['groupVolume:1', 'playback:1', 'homeTheater:1'].map((namespace) => sentVia(host, namespace, 'subscribe').length);
    expect(counts(PRIMARY)).toEqual([1, 1, 1]);
    expect(counts(OFFICE_IP)).toEqual([1, 1, 0]);
    expect(counts(BED_IP)).toEqual([1, 1, 0]);
  });

  it('keeps a diagnostic unsubscribed through disconnect() and connect()', async () => {
    const household = await connectedHousehold(solo);
    await household.player('Office').homeTheater.unsubscribe();
    const before = sentVia(OFFICE_IP, 'homeTheater:1', 'subscribe').length;

    await household.disconnect();
    await household.connect();

    expect(sentVia(OFFICE_IP, 'homeTheater:1', 'subscribe').length).toBe(before);
    expect(sentVia(BED_IP, 'homeTheater:1', 'subscribe').length).toBeGreaterThan(1);
  });
});

describe('reconnect setup does not stall on a stuck resubscribe', () => {
  it("completes a primary reconnect run even though a speaker's resubscribe never answers", async () => {
    const household = await connectedHousehold(solo);
    // Diagnostics already subscribed Office to groupVolume/playback/homeTheater at first connect.
    unansweredSubscribes.add(OFFICE_IP);
    try {
      const run = fireConnected(PRIMARY);
      const timeout = new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error('primary reconnect waited on a stuck resubscribe')), 1000));
      await expect(Promise.race([run, timeout])).resolves.toBeUndefined();
    } finally {
      unansweredSubscribes.delete(OFFICE_IP);
    }
    void household;
  });
});

describe('speaker socket errors', () => {
  const refused = () => new ConnectionError(ErrorCode.CONNECTION_FAILED, 'Failed to connect: ECONNREFUSED');
  const slowed = () =>
    new ConnectionError(ErrorCode.RECONNECT_SLOWED, 'Reconnect slowed after 94 attempts; retrying every 300000ms');
  const officeLines = (log: any, level: 'warn' | 'debug') =>
    log[level].mock.calls.map((call: unknown[]) => String(call[0])).filter((l: string) => l.startsWith('Speaker Office'));

  it("forwards the primary's RECONNECT_SLOWED to the household, and never a speaker's", async () => {
    const household = await connectedHousehold(solo);
    const heard: string[] = [];
    household.on('error', (e: any) => heard.push(e.code));

    socket(OFFICE_IP)._emit('error', slowed());
    socket(BED_IP)._emit('error', slowed());
    socket(PRIMARY)._emit('error', slowed());

    expect(heard).toEqual(['RECONNECT_SLOWED']);
  });

  it("logs a speaker's failed attempts at warn once per outage, the rest at debug, and nothing at error", async () => {
    const log = logger();
    await connectedHousehold(solo, { logger: log });

    socket(OFFICE_IP)._emit('error', refused());
    socket(OFFICE_IP)._emit('error', refused());
    socket(OFFICE_IP)._emit('error', refused());
    socket(OFFICE_IP)._emit('error', slowed());
    socket(OFFICE_IP)._emit('error', refused());

    expect(officeLines(log, 'warn')).toEqual([
      `Speaker Office (${OFFICE_IP}): Failed to connect: ECONNREFUSED`,
      `Speaker Office (${OFFICE_IP}): Reconnect slowed after 94 attempts; retrying every 300000ms`,
    ]);
    expect(officeLines(log, 'debug')).toHaveLength(3);
    // This mock has no connection safety net; SonosConnection.test.ts covers it standing down for a second listener.
    expect(log.error).not.toHaveBeenCalled();
  });

  it("warns once for a speaker's failed first connect, whether or not its socket reported the failure", async () => {
    const log = logger();
    failingConnects.set(OFFICE_IP, 'refused');
    failingConnects.set(BED_IP, 'closed');
    try {
      await connectedHousehold(solo, { logger: log });
    } finally {
      failingConnects.clear();
    }
    const warns = (name: string) =>
      log.warn.mock.calls.map((call: unknown[]) => String(call[0])).filter((line: string) => line.includes(name));

    expect(warns('Office')).toEqual([`Speaker Office (${OFFICE_IP}): Failed to connect: ECONNREFUSED`]);
    expect(warns('Bedroom')).toEqual(['Initial connect to Bedroom failed; reconnect loop will retry']);
  });

  it("warns again for a speaker's next outage once its socket has connected", async () => {
    const log = logger();
    await connectedHousehold(solo, { logger: log });

    socket(OFFICE_IP)._emit('error', refused());
    socket(OFFICE_IP)._emit('error', refused());
    socket(OFFICE_IP)._emit('connected');
    socket(OFFICE_IP)._emit('error', refused());

    expect(officeLines(log, 'warn')).toHaveLength(2);
    expect(officeLines(log, 'debug')).toHaveLength(1);
  });

  it("hands every speaker socket the household's reconnect options, slow tail included", async () => {
    const reconnect = { maxAttempts: Infinity, slowAfter: 94, slowDelay: 300_000 };
    await connectedHousehold(solo, { reconnect });

    for (const host of [PRIMARY, OFFICE_IP, BED_IP]) {
      expect(socket(host).opts.reconnect).toMatchObject(reconnect);
    }
  });
});
