import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CommentEntity } from './comment.entity';

@Injectable()
export class CommentService {
  constructor(
    @InjectRepository(CommentEntity)
    private readonly repository: Repository<CommentEntity>,
  ) {}

  findOne(id: number): Promise<CommentEntity | null> {
    return this.repository.findOneBy({ id });
  }

  async create(comment: Partial<CommentEntity>): Promise<CommentEntity> {
    const created = this.repository.create(comment);
    return await this.repository.save(created);
  }

  findByDoc(docId: number): Promise<CommentEntity[]> {
    return this.repository.find({
      where: { doc: { id: docId } },
      order: { createdAt: 'DESC' },
    });
  }

  findByResource(resourceId: number): Promise<CommentEntity[]> {
    return this.repository.find({
      where: { resource: { id: resourceId } },
      order: { createdAt: 'DESC' },
    });
  }

  private async root(id: number) {
    const comment = await this.repository.findOne({
      where: { id },
      relations: { doc: true, resource: true },
      select: {
        id: true,
        parentId: true,
        resolvedAt: true,
        doc: { id: true },
        resource: { id: true },
      },
    });
    if (!comment) throw new NotFoundException('Comment not found');
    if (comment.parentId != null)
      throw new BadRequestException('Select the original comment');
    return comment;
  }

  async reply(id: number, content: string) {
    const root = await this.root(id);
    if (root.resolvedAt || !content.trim())
      throw new BadRequestException('Cannot add this reply');
    return this.create({
      parentId: id,
      content: content.trim(),
      doc: root.doc,
      resource: root.resource,
    });
  }

  async resolve(id: number, resolved: boolean) {
    const root = await this.root(id);
    return this.update(id, {
      resolvedAt: resolved ? (root.resolvedAt ?? new Date()) : null,
    });
  }

  async update(
    id: number,
    commentData: Partial<CommentEntity>,
  ): Promise<CommentEntity | null> {
    const comment = await this.repository.preload({ id, ...commentData });
    if (!comment) return null;
    return this.repository.save(comment);
  }

  async delete(id: number): Promise<void> {
    await this.repository.delete({ id });
  }
}
