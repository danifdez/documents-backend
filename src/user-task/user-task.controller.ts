import {
  Controller,
  BadRequestException,
  Get,
  Post,
  Body,
  Param,
  Patch,
  Delete,
  ParseIntPipe,
} from '@nestjs/common';
import { UserTaskService } from './user-task.service';
import { UserTaskEntity } from './user-task.entity';
import { CreateUserTaskDto, UpdateUserTaskDto } from './dto/user-task.dto';

@Controller('user-tasks')
export class UserTaskController {
  constructor(private readonly userTaskService: UserTaskService) {}

  @Get()
  async findAll(): Promise<UserTaskEntity[]> {
    return await this.userTaskService.findAll();
  }

  @Get('general')
  async findGeneral(): Promise<UserTaskEntity[]> {
    return await this.userTaskService.findGeneral();
  }

  @Get(':id')
  async findOne(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<UserTaskEntity | null> {
    return await this.userTaskService.findOne(id);
  }

  @Get('project/:projectId')
  async findByProject(
    @Param('projectId', ParseIntPipe) projectId: number,
  ): Promise<UserTaskEntity[]> {
    return await this.userTaskService.findByProject(projectId);
  }

  @Post()
  async create(@Body() dto: CreateUserTaskDto): Promise<UserTaskEntity> {
    return await this.userTaskService.create(dto);
  }

  @Patch(':id')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateUserTaskDto,
  ): Promise<UserTaskEntity | null> {
    return await this.userTaskService.update(id, dto);
  }

  @Delete('completed/:scope/:id')
  removeCompleted(
    @Param('scope') scope: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    if (
      scope !== 'workspace' &&
      (!/^[1-9]\d*$/.test(scope) || !Number.isSafeInteger(Number(scope)))
    ) {
      throw new BadRequestException('Invalid task scope');
    }
    return this.userTaskService.removeCompleted(
      id,
      scope === 'workspace' ? null : Number(scope),
    );
  }

  @Delete(':id')
  async remove(@Param('id', ParseIntPipe) id: number) {
    return await this.userTaskService.remove(id);
  }
}
