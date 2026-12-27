import { Module } from '@nestjs/common';
import { ModelController } from './model.controller';
import { ExecutionModule } from '../execution/execution.module';
import { ResourceModule } from '../resource/resource.module';
import { ModelService } from './model.service';
import { GraphModule } from '../graph/graph.module';
import { BrowserInferenceController } from './browser-inference.controller';

@Module({
  imports: [ExecutionModule, ResourceModule, GraphModule],
  controllers: [ModelController, BrowserInferenceController],
  providers: [ModelService],
  exports: [ModelService],
})
export class ModelModule {}
