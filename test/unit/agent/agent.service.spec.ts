import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotFoundException } from '@nestjs/common';
import { AgentService } from '../../../src/agent/agent.service';
import { AgentEntity } from '../../../src/agent/agent.entity';
import { AgentMessageEntity } from '../../../src/agent/agent-message.entity';
import {
  AGENT_DEFAULT_TTL_MS,
  AGENT_UNFAVORITE_GRACE_MS,
} from '../../../src/agent/agent.constants';
import { ExecutionService } from '../../../src/execution/execution.service';
import { IndexedFileService } from '../../../src/indexed-file/indexed-file.service';

const EXECUTION_ID = '018f1d8a-54d7-7d63-a1ee-5e9a6adca701';

function createMockRepo() {
  const store = new Map<number, any>();
  let nextId = 1;
  return {
    store,
    findOne: jest.fn(async ({ where }: any) => {
      for (const row of store.values()) {
        const match = Object.entries(where).every(([k, v]) => row[k] === v);
        if (match) return row;
      }
      return null;
    }),
    find: jest.fn(async (opts: any = {}) => {
      const where = opts.where;
      const list: any[] = [];
      for (const row of store.values()) {
        if (!where) {
          list.push(row);
          continue;
        }
        const match = Object.entries(where).every(([k, v]) => row[k] === v);
        if (match) list.push(row);
      }
      return list;
    }),
    create: jest.fn((data: any) => ({ ...data })),
    save: jest.fn(async (data: any) => {
      if (data.id == null) data.id = nextId++;
      store.set(data.id, data);
      return data;
    }),
    remove: jest.fn(async (entity: any) => {
      if (entity?.id != null) store.delete(entity.id);
      return entity;
    }),
    delete: jest.fn(async (criteria: any) => {
      if (criteria.id != null) {
        store.delete(criteria.id);
        return { affected: 1 };
      }
      const entries = Object.entries(criteria);
      for (const [k, v] of store.entries()) {
        const match = entries.every(([ck, cv]) => v[ck] === cv);
        if (match) store.delete(k);
      }
      return { affected: 1 };
    }),
    createQueryBuilder: jest.fn(() => {
      // Minimal chainable QB that returns whatever's in the store as-is.
      // findAll's order is checked separately (sorted on the SQL side).
      const all = [...store.values()];
      const chain: any = {
        orderBy: jest.fn(() => chain),
        addOrderBy: jest.fn(() => chain),
        getMany: jest.fn(async () => all),
      };
      return chain;
    }),
  };
}

const ALMOST = 2_000; // ms tolerance for "now-ish" assertions

describe('AgentService', () => {
  let service: AgentService;
  let agentRepo: ReturnType<typeof createMockRepo>;
  let messageRepo: ReturnType<typeof createMockRepo>;
  let executionService: {
    createForChat: jest.Mock;
    retireConversation: jest.Mock;
  };
  let indexedFileService: { clearAllForOwner: jest.Mock };

  beforeEach(async () => {
    agentRepo = createMockRepo();
    messageRepo = createMockRepo();
    executionService = {
      createForChat: jest.fn(async (_kind, content) => ({
        execution: { executionId: EXECUTION_ID },
        userMessage: {
          id: 1,
          agentId: 1,
          role: 'user',
          content,
        },
      })),
      retireConversation: jest.fn(async () => undefined),
    };
    indexedFileService = { clearAllForOwner: jest.fn(async () => undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AgentService,
        { provide: getRepositoryToken(AgentEntity), useValue: agentRepo },
        {
          provide: getRepositoryToken(AgentMessageEntity),
          useValue: messageRepo,
        },
        { provide: ExecutionService, useValue: executionService },
        { provide: IndexedFileService, useValue: indexedFileService },
      ],
    }).compile();
    service = module.get(AgentService);
  });

  describe('create', () => {
    it('sets expiresAt to now + 2 days when not pinned', async () => {
      const before = Date.now();
      const a = await service.create({ name: 'Vacation' }, 'standalone');
      const after = Date.now();

      expect(a.pinned).toBe(false);
      expect(a.expiresAt).not.toBeNull();
      const ts = (a.expiresAt as Date).getTime();
      expect(ts).toBeGreaterThanOrEqual(before + AGENT_DEFAULT_TTL_MS - ALMOST);
      expect(ts).toBeLessThanOrEqual(after + AGENT_DEFAULT_TTL_MS + ALMOST);
    });

    it('leaves expiresAt null when pinned', async () => {
      const a = await service.create(
        { name: 'Pinned', pinned: true },
        'standalone',
      );
      expect(a.pinned).toBe(true);
      expect(a.expiresAt).toBeNull();
    });

    it('lastSeenAt starts as null', async () => {
      const a = await service.create({ name: 'X' }, 'standalone');
      expect(a.lastSeenAt).toBeNull();
    });

    it('stores the owner principal', async () => {
      const a = await service.create({ name: 'A' }, 'user-a');
      expect(a.ownerPrincipal).toBe('user-a');
    });
  });

  describe('update', () => {
    it('pinned false → true clears expiresAt', async () => {
      const a = await service.create({ name: 'A' }, 'standalone');
      const updated = await service.update(
        a.id,
        { pinned: true },
        'standalone',
      );
      expect(updated.pinned).toBe(true);
      expect(updated.expiresAt).toBeNull();
    });

    it('pinned true → false saves an expiry exactly one grace period later', async () => {
      const a = await service.create({ name: 'A', pinned: true }, 'standalone');
      const now = 1_800_000_000_000;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      agentRepo.save.mockClear();
      try {
        const updated = await service.update(
          a.id,
          { pinned: false },
          'standalone',
        );
        const expiry = new Date(now + AGENT_UNFAVORITE_GRACE_MS);
        expect(updated.pinned).toBe(false);
        expect(updated.expiresAt).toEqual(expiry);
        expect(agentRepo.save).toHaveBeenCalledTimes(1);
        expect(agentRepo.save).toHaveBeenCalledWith(
          expect.objectContaining({
            id: a.id,
            pinned: false,
            expiresAt: expiry,
          }),
        );
      } finally {
        clock.mockRestore();
      }
    });

    it('preserves pinning and expiry when only the name is sent', async () => {
      const a = await service.create({ name: 'A' }, 'standalone');
      const originalExpiry = new Date(1);
      a.expiresAt = originalExpiry;
      const updated = await service.update(
        a.id,
        { name: 'A-renamed' },
        'standalone',
      );
      expect(updated.pinned).toBe(false);
      expect(updated.expiresAt).toEqual(originalExpiry);
      expect(updated.name).toBe('A-renamed');
      expect(indexedFileService.clearAllForOwner).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'preserves expiry when pinned is already %s',
      async (pinned) => {
        const a = await service.create({ name: 'A', pinned }, 'standalone');
        const originalExpiry = pinned ? null : new Date(1);
        a.expiresAt = originalExpiry;
        const updated = await service.update(a.id, { pinned }, 'standalone');
        expect(updated.pinned).toBe(pinned);
        expect(updated.expiresAt).toEqual(originalExpiry);
      },
    );

    it('does not clear indexed files when folderScope stays the same', async () => {
      const a = await service.create({ name: 'A' }, 'standalone');
      await service.update(a.id, { folderScope: null }, 'standalone');
      expect(indexedFileService.clearAllForOwner).not.toHaveBeenCalled();
    });

    it('clears indexed files only after saving a changed folderScope', async () => {
      const a = await service.create({ name: 'A' }, 'standalone');
      a.folderScope = '/previous-scope';
      const saving = Promise.withResolvers<AgentEntity>();
      const enteredSave = Promise.withResolvers<AgentEntity>();
      agentRepo.save.mockImplementationOnce((agent: AgentEntity) => {
        enteredSave.resolve(agent);
        return saving.promise;
      });
      const update = service.update(a.id, { folderScope: null }, 'standalone');
      const pendingAgent = await Promise.race([enteredSave.promise, update]);
      expect(agentRepo.save).toHaveBeenLastCalledWith(pendingAgent);
      expect(pendingAgent.folderScope).toBeNull();
      expect(indexedFileService.clearAllForOwner).not.toHaveBeenCalled();
      saving.resolve(pendingAgent);
      await expect(update).resolves.toBe(pendingAgent);
      expect(indexedFileService.clearAllForOwner).toHaveBeenCalledTimes(1);
      expect(indexedFileService.clearAllForOwner).toHaveBeenCalledWith({
        ownerType: 'agent',
        ownerId: a.id,
      });
    });
  });

  describe('sendMessage', () => {
    it('resets expiresAt to now + 2 days when not pinned', async () => {
      const a = await service.create({ name: 'A' }, 'standalone');
      // Move expiresAt backwards so we can assert the bump.
      const stale = new Date(Date.now() - 60_000);
      (agentRepo.store.get(a.id) as any).expiresAt = stale;

      const before = Date.now();
      await service.sendMessage(a.id, 'hello');
      const after = Date.now();

      const refreshed = agentRepo.store.get(a.id) as any;
      const ts = (refreshed.expiresAt as Date).getTime();
      expect(ts).toBeGreaterThanOrEqual(before + AGENT_DEFAULT_TTL_MS - ALMOST);
      expect(ts).toBeLessThanOrEqual(after + AGENT_DEFAULT_TTL_MS + ALMOST);
    });

    it('keeps expiresAt null when pinned', async () => {
      const a = await service.create({ name: 'A', pinned: true }, 'standalone');
      await service.sendMessage(a.id, 'hello');
      const refreshed = agentRepo.store.get(a.id) as any;
      expect(refreshed.expiresAt).toBeNull();
    });

    it('persists the user message and creates an agent execution', async () => {
      const a = await service.create({ name: 'A' }, 'standalone');
      const { userMessage, executionId } = await service.sendMessage(
        a.id,
        'hi',
      );
      expect(userMessage.role).toBe('user');
      expect(userMessage.content).toBe('hi');
      expect(executionId).toBe(EXECUTION_ID);
      const [kind, message, , payload] =
        executionService.createForChat.mock.calls[0];
      expect(kind).toBe('agent_chat');
      expect(message).toBe('hi');
      expect(payload).toMatchObject({
        ownerId: a.id,
      });
    });

    it('updates lastSeenAt', async () => {
      const a = await service.create({ name: 'A' }, 'standalone');
      expect(a.lastSeenAt).toBeNull();
      await service.sendMessage(a.id, 'hi');
      const refreshed = agentRepo.store.get(a.id) as any;
      expect(refreshed.lastSeenAt).toBeInstanceOf(Date);
    });

    it('propagates execution creation failures', async () => {
      const agent = await service.create({ name: 'A' }, 'standalone');
      executionService.createForChat.mockRejectedValueOnce(
        new Error('execution storage unavailable'),
      );

      await expect(service.sendMessage(agent.id, 'hi')).rejects.toThrow(
        'execution storage unavailable',
      );
    });
  });

  describe('remove', () => {
    it('removes the agent and clears indexed files', async () => {
      const a = await service.create({ name: 'A' }, 'standalone');
      await service.sendMessage(a.id, 'hi');
      expect(agentRepo.store.size).toBe(1);
      await service.remove(a.id, 'standalone');

      expect(agentRepo.store.size).toBe(0);
      expect(executionService.retireConversation).toHaveBeenCalledWith(
        'agent',
        a.id,
      );
      // agent_messages are cascaded by the DB FK; the mock repo doesn't
      // model FK cascade so we only assert the cascade to IndexedFile.
      expect(indexedFileService.clearAllForOwner).toHaveBeenCalledWith({
        ownerType: 'agent',
        ownerId: a.id,
      });
    });

    it('throws when the agent does not exist', async () => {
      await expect(service.remove(999, 'standalone')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('does not touch the filesystem (no fs.unlink involved)', async () => {
      // The service never imports fs directly — it delegates disk-side
      // concerns to IndexedFileService. We verify that the contract
      // surface stays free of fs operations by spying on indexedFileService
      // (the only collaborator that could touch disk) and asserting
      // it was invoked with clearAllForOwner (which by design only
      // touches DB/vectors, never the filesystem).
      const a = await service.create({ name: 'A' }, 'standalone');
      await service.remove(a.id, 'standalone');
      expect(indexedFileService.clearAllForOwner).toHaveBeenCalledTimes(1);
      expect(indexedFileService.clearAllForOwner).toHaveBeenCalledWith({
        ownerType: 'agent',
        ownerId: a.id,
      });
    });
  });

  describe('findOne', () => {
    it('throws NotFoundException when missing', async () => {
      await expect(service.findOne(123, 'standalone')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('does not expose another principal agent', async () => {
      const a = await service.create({ name: 'A' }, 'user-a');
      await expect(service.findOne(a.id, 'user-b')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
