import { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Wizard step 5 "Generar con IA" texts into the
// existing jvariables page 'registraralojamiento' (same approach as
// SeedSteps5To7Variables1790900000007: existing variables are skipped;
// down deletes only these keys, never the page).
const CUSTOMER = 'v4p';
const PAGE = 'registraralojamiento';

const VARIABLES: readonly (readonly [string, string])[] = [
    ['fsc_s5_gen_btn', 'Generar con IA'],
    ['fsc_s5_gen_busy', 'Generando…'],
    ['fsc_s5_gen_help', 'Crea un borrador de las dos descripciones con los datos de los pasos anteriores. Revísalo: la IA puede equivocarse.'],
    ['fsc_s5_gen_confirm', 'Se reemplazarán las descripciones actuales por un texto nuevo (usaremos lo que ya escribiste como referencia). ¿Continuar?'],
    ['fsc_s5_gen_done', 'Borrador generado. Revísalo y ajústalo a tu gusto.'],
    ['fsc_s5_gen_undo', 'Deshacer'],
    ['fsc_s5_gen_undone', 'Se ha restaurado el texto anterior.'],
    ['fsc_s5_gen_remaining', 'Te quedan {n} generaciones hoy.'],
    ['fsc_s5_gen_limit', 'Has alcanzado el límite de generaciones. Vuelve a intentarlo en {min} min.'],
    ['fsc_s5_gen_missing', 'Completa el nombre y la población del alojamiento antes de generar la descripción.'],
    ['fsc_s5_gen_error', 'No se pudo generar la descripción. Inténtalo de nuevo en unos minutos.'],
];

export class SeedStep5GenerateVariables1791500000029 implements MigrationInterface {
    name = 'SeedStep5GenerateVariables1791500000029'

    public async up(queryRunner: QueryRunner): Promise<void> {
        let pageId = await this.findPageId(queryRunner);
        if (pageId === undefined) {
            const [{ next_sequence }] = await queryRunner.query(
                `SELECT COALESCE(MAX(\`sequence\`), 0) + 10 AS next_sequence FROM \`v4p_jvariables0\` WHERE \`customer\` = ?`,
                [CUSTOMER],
            ) as { next_sequence: number | string }[];
            await queryRunner.query(
                `INSERT INTO \`v4p_jvariables0\` (\`customer\`, \`sequence\`, \`pagina\`, \`seocaption_l1\`, \`seodescription_l1\`) VALUES (?, ?, ?, '-', '-')`,
                [CUSTOMER, Number(next_sequence), PAGE],
            );
            pageId = await this.findPageId(queryRunner);
        }
        if (pageId === undefined) {
            throw new Error(`could not create v4p_jvariables0 row for pagina=${PAGE}`);
        }

        const existing = await queryRunner.query(
            `SELECT \`variable\`, \`sequence\` FROM \`v4p_jvariables1\` WHERE \`customer\` = ? AND \`idback\` = ?`,
            [CUSTOMER, String(pageId)],
        ) as { variable: string; sequence: number | null }[];
        const existingKeys = new Set(existing.map(row => row.variable));
        let sequence = Math.max(0, ...existing.map(row => Number(row.sequence ?? 0)));

        for (const [variable, text] of VARIABLES) {
            if (existingKeys.has(variable)) {
                continue;
            }
            sequence += 10;
            await queryRunner.query(
                `INSERT INTO \`v4p_jvariables1\` (\`customer\`, \`idback\`, \`sequence\`, \`variable\`, \`description_l1\`) VALUES (?, ?, ?, ?, ?)`,
                [CUSTOMER, String(pageId), sequence, variable, text],
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        const pageId = await this.findPageId(queryRunner);
        if (pageId === undefined) {
            return;
        }
        await queryRunner.query(
            `DELETE FROM \`v4p_jvariables1\` WHERE \`customer\` = ? AND \`idback\` = ? AND \`variable\` IN (?)`,
            [CUSTOMER, String(pageId), VARIABLES.map(([variable]) => variable)],
        );
    }

    private async findPageId(queryRunner: QueryRunner): Promise<number | undefined> {
        const rows = await queryRunner.query(
            `SELECT \`id\` FROM \`v4p_jvariables0\` WHERE \`customer\` = ? AND \`pagina\` = ? ORDER BY \`id\` LIMIT 1`,
            [CUSTOMER, PAGE],
        ) as { id: number }[];
        const [first] = rows as ({ id: number } | undefined)[];
        return first === undefined ? undefined : Number(first.id);
    }
}
