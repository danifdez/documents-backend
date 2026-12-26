import { MigrationInterface, QueryRunner } from 'typeorm';

export class ChangeEmbeddingDimensions1794800000002 implements MigrationInterface {
  name = 'ChangeEmbeddingDimensions1794800000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.changeDimensions(queryRunner, 768);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.changeDimensions(queryRunner, 384);
  }

  private async changeDimensions(
    queryRunner: QueryRunner,
    dimensions: 384 | 768,
  ): Promise<void> {
    // Vectors from different embedding models are incompatible.
    await queryRunner.query('TRUNCATE TABLE rag_chunks, indexed_file_chunks');
    await queryRunner.query(
      'UPDATE indexed_files SET embedding_id = NULL WHERE embedding_id IS NOT NULL',
    );
    await queryRunner.query(
      `ALTER TABLE "rag_chunks" ALTER COLUMN "embedding" TYPE vector(${dimensions})`,
    );
    await queryRunner.query(
      `ALTER TABLE "indexed_file_chunks" ALTER COLUMN "embedding" TYPE vector(${dimensions})`,
    );
  }
}
