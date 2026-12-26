import { GraphModule } from '../graph/graph.module';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { EntityController } from './entity.controller';
import { EntityService } from './entity.service';
import { EntityTypeModule } from '../entity-type/entity-type.module';
import { ResourceModule } from '../resource/resource.module';

@Module({
  imports: [DatabaseModule, GraphModule, EntityTypeModule, ResourceModule],
  controllers: [EntityController],
  providers: [EntityService],
  exports: [EntityService],
})
export class EntityModule {}
