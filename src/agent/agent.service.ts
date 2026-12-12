import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  forwardRef,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AgentEntity } from './agent.entity';
import { AgentMessageEntity } from './agent-message.entity';
import { CreateAgentDto, UpdateAgentDto } from './dto/agent.dto';
import { ExecutionService } from '../execution/execution.service';
import { IndexedFileService } from '../indexed-file/indexed-file.service';
import {
  validateFolderScope,
  folderScopeReasonToMessage,
} from '../assistant/folder-scope.validator';
import {
  AGENT_DEFAULT_TTL_MS,
  AGENT_UNFAVORITE_GRACE_MS,
} from './agent.constants';
import {
  ExecutionAccessScope,
  STANDALONE_EXECUTION_ACCESS_SCOPE,
} from '../execution/execution.types';
import { ChatMessageStore } from '../common/chat-message.store';

@Injectable()
export class AgentService {
  private readonly logger = new Logger(AgentService.name);
  private readonly messages: ChatMessageStore<AgentMessageEntity>;

  constructor(
    @InjectRepository(AgentEntity)
    private readonly agentRepo: Repository<AgentEntity>,
    @InjectRepository(AgentMessageEntity)
    messageRepo: Repository<AgentMessageEntity>,
    @Inject(forwardRef(() => IndexedFileService))
    private readonly indexedFileService: IndexedFileService,
    private readonly executionService: ExecutionService,
  ) {
    this.messages = new ChatMessageStore<AgentMessageEntity>(messageRepo, {
      where: (agentId) => ({ agentId }),
    });
  }

  findAll(ownerPrincipal: string): Promise<AgentEntity[]> {
    return this.agentRepo
      .createQueryBuilder('a')
      .where('a.owner_principal = :ownerPrincipal', { ownerPrincipal })
      .orderBy('a.pinned', 'DESC')
      .addOrderBy('a.last_seen_at', 'DESC', 'NULLS LAST')
      .addOrderBy('a.id', 'DESC')
      .getMany();
  }

  async findOne(id: number, ownerPrincipal: string): Promise<AgentEntity> {
    const a = await this.agentRepo.findOne({
      where: { id, ownerPrincipal },
    });
    if (!a) throw new NotFoundException(`Agent ${id} not found`);
    return a;
  }

  async create(
    dto: CreateAgentDto,
    ownerPrincipal: string,
  ): Promise<AgentEntity> {
    const folderScope = await this.resolveFolderScope(dto.folderScope);
    const pinned = dto.pinned ?? false;
    const now = Date.now();
    const expiresAt = pinned ? null : new Date(now + AGENT_DEFAULT_TTL_MS);

    const created = this.agentRepo.create({
      name: dto.name,
      systemPrompt: dto.systemPrompt ?? null,
      folderScope,
      icon: dto.icon ?? null,
      sub: dto.sub ?? null,
      pinned,
      lastSeenAt: null,
      expiresAt,
      ownerPrincipal,
    });
    return this.agentRepo.save(created);
  }

  async update(
    id: number,
    dto: UpdateAgentDto,
    ownerPrincipal: string,
  ): Promise<AgentEntity> {
    const a = await this.findOne(id, ownerPrincipal);
    const previousFolderScope = a.folderScope;
    const previousPinned = a.pinned;

    if (dto.name !== undefined) a.name = dto.name;
    if (dto.systemPrompt !== undefined) a.systemPrompt = dto.systemPrompt;
    if (dto.folderScope !== undefined)
      a.folderScope = await this.resolveFolderScope(dto.folderScope);
    if (dto.icon !== undefined) a.icon = dto.icon;
    if (dto.sub !== undefined) a.sub = dto.sub;

    this.applyPinnedChange(a, dto.pinned, previousPinned);

    const saved = await this.agentRepo.save(a);

    if (
      dto.folderScope !== undefined &&
      previousFolderScope !== saved.folderScope
    ) {
      try {
        await this.indexedFileService.clearAllForOwner({
          ownerType: 'agent',
          ownerId: saved.id,
        });
      } catch (e: any) {
        this.logger.error(
          `Failed to clear indexed files for agent ${saved.id}: ${e?.message ?? e}`,
        );
      }
    }

    return saved;
  }

  private applyPinnedChange(
    a: AgentEntity,
    pinned: UpdateAgentDto['pinned'],
    previousPinned: AgentEntity['pinned'],
  ): void {
    if (pinned !== undefined && pinned !== previousPinned) {
      a.pinned = pinned;
      if (pinned === true) {
        a.expiresAt = null;
      } else {
        a.expiresAt = new Date(Date.now() + AGENT_UNFAVORITE_GRACE_MS);
      }
    }
  }

  async remove(id: number, ownerPrincipal: string): Promise<void> {
    const a = await this.findOne(id, ownerPrincipal);
    await this.removeEntity(a);
  }

  /**
   * System cleanup path used by the expiration cron. It intentionally skips
   * the user ownership check because the caller already selected expired rows.
   */
  async removeSystem(id: number): Promise<void> {
    const a = await this.agentRepo.findOneBy({ id });
    if (!a) return;
    await this.removeEntity(a);
  }

  private async removeEntity(a: AgentEntity): Promise<void> {
    await this.executionService.retireConversation('agent', a.id);
    try {
      await this.indexedFileService.clearAllForOwner({
        ownerType: 'agent',
        ownerId: a.id,
      });
    } catch (e: any) {
      this.logger.error(
        `Failed to clear indexed files while removing agent ${a.id}: ${e?.message ?? e}`,
      );
    }
    await this.agentRepo.remove(a);
  }

  async getMessages(
    agentId: number,
    ownerPrincipal: string,
    opts: { limit?: number; before?: number } = {},
  ): Promise<{ messages: AgentMessageEntity[]; hasMore: boolean }> {
    await this.findOne(agentId, ownerPrincipal);
    return this.messages.page(agentId, opts);
  }

  async sendMessage(
    agentId: number,
    content: string,
    accessScope: ExecutionAccessScope = STANDALONE_EXECUTION_ACCESS_SCOPE,
  ): Promise<{
    userMessage: AgentMessageEntity;
    executionId: string;
  }> {
    const agent = await this.findOne(agentId, accessScope.ownerPrincipal);

    this.touchInteraction(agent);
    await this.agentRepo.save(agent);

    const { execution, userMessage } =
      await this.executionService.createForChat(
        'agent_chat',
        content,
        accessScope,
        {
          ownerId: agent.id,
          systemPrompt: agent.systemPrompt ?? null,
          folderScope: agent.folderScope,
        },
      );

    return {
      userMessage: userMessage as AgentMessageEntity,
      executionId: execution.executionId,
    };
  }

  private touchInteraction(agent: AgentEntity): void {
    agent.lastSeenAt = new Date();
    if (!agent.pinned) {
      agent.expiresAt = new Date(Date.now() + AGENT_DEFAULT_TTL_MS);
    } else {
      agent.expiresAt = null;
    }
  }

  private async resolveFolderScope(
    input: string | null | undefined,
  ): Promise<string | null> {
    if (input === undefined || input === null || input === '') return null;
    const result = await validateFolderScope(input);
    if (result.ok === true) {
      return (result as { ok: true; absolutePath: string }).absolutePath;
    }
    const reason = (result as { ok: false; reason: any }).reason;
    throw new BadRequestException(folderScopeReasonToMessage(reason));
  }
}
