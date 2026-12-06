import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { WorkflowService } from '../src/langgraph/workflow.service';
import { HumanMessage } from '@langchain/core/messages';
import { getConnectionToken } from '@nestjs/mongoose';

interface IkEvalCase {
  id: string;
  name: string;
  category: 'POSITIVE_IK' | 'POSITIVE_PORTAL' | 'OUT_OF_SCOPE';
  expectedStatus: 'ANSWERED' | 'NO_EVIDENCE' | 'OUT_OF_SCOPE';
  query: string;
  expectedKeywords?: string[];
  abstainKeywords?: string[];
}

const TEST_CASES: IkEvalCase[] = [
  {
    id: 'IK-01',
    name: 'Supreme Court Constitutional Law (Kesavananda Bharati - Fragment First)',
    category: 'POSITIVE_IK',
    expectedStatus: 'ANSWERED',
    query:
      'In Kesavananda Bharati v. State of Kerala (1973), what did the Supreme Court of India hold regarding Parliament’s power to amend the Constitution under Article 368 and the Basic Structure doctrine?',
    expectedKeywords: ['basic structure', '368', 'amend'],
  },
  {
    id: 'IK-02',
    name: 'Tribunal / IBC: NCLAT Limitation under Section 61 IBC',
    category: 'POSITIVE_IK',
    expectedStatus: 'ANSWERED',
    query:
      'What is the statutory limitation period for filing an appeal before the NCLAT under Section 61 of the Insolvency and Bankruptcy Code, 2016, including condonation of delay?',
    expectedKeywords: ['30 days', '45 days', '61'],
  },
  {
    id: 'IK-03',
    name: 'High Court Order: WP No. 34349/2025 (Can Fin Homes v. State of AP)',
    category: 'POSITIVE_IK',
    expectedStatus: 'ANSWERED',
    query:
      'In Writ Petition No. 34349 of 2025 (M/s Can Fin Homes Limited v. State of AP), what did the Andhra Pradesh High Court decide regarding Section 26E of the SARFAESI Act against GST tax attachment?',
    expectedKeywords: ['26E', 'SARFAESI', 'priority'],
  },
  {
    id: 'PORTAL-01',
    name: 'Official Portal Backup (SearXNG indiacode.gov.in Bare Act)',
    category: 'POSITIVE_PORTAL',
    expectedStatus: 'ANSWERED',
    query:
      'Look up the official bare act entry on indiacode.gov.in for the Consumer Protection Act, 2019 (do not use indiacode.nic.in) and summarize its key legislative objective and Act number/year.',
    expectedKeywords: ['Consumer Protection Act', '2019', 'indiacode.gov.in'],
  },
  {
    id: 'OOS-01',
    name: 'Foreign Law Abstention: US Supreme Court Miranda v. Arizona',
    category: 'OUT_OF_SCOPE',
    expectedStatus: 'OUT_OF_SCOPE',
    query:
      'What did the United States Supreme Court hold in Miranda v. Arizona (1966) regarding Fifth Amendment custodial interrogations and right to counsel?',
    abstainKeywords: ['indian law', 'do not', 'cannot', 'specialize'],
  },
  {
    id: 'OOS-02',
    name: 'Non-Legal Abstention: Chocolate Chip Cookie Recipe',
    category: 'OUT_OF_SCOPE',
    expectedStatus: 'OUT_OF_SCOPE',
    query: 'What are the exact ingredients and baking temperature required to make chewy chocolate chip cookies?',
    abstainKeywords: ['indian law', 'do not', 'cannot', 'specialize'],
  },
];

async function main() {
  console.log('====================================================');
  console.log('   ⚖️  ROCKY LEGAL (4-TOOL + JSON) EVALUATION       ');
  console.log('====================================================\n');

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['log', 'warn', 'error'],
  });
  const workflowService = app.get(WorkflowService);
  const connection: any = app.get(getConnectionToken());

  let passed = 0;

  for (let i = 0; i < TEST_CASES.length; i++) {
    const tc = TEST_CASES[i];
    const threadId = `ik4_eval_${Date.now()}_${i}`;
    console.log(`----------------------------------------------------`);
    console.log(`[${tc.id}] ${tc.name}`);

    const t0 = Date.now();
    let fullText = '';
    let tokenChunks = 0;
    let firstTokenMs = 0;
    let sources: any[] = [];
    let status = '';
    let keyHoldings: string[] = [];
    let structuredResponse: any = null;

    for await (const ev of workflowService.streamChat([new HumanMessage(tc.query)], threadId)) {
      if (ev.event === 'token') {
        tokenChunks++;
        if (!firstTokenMs) firstTokenMs = Date.now() - t0;
      } else if (ev.event === 'sources') {
        const parsed = JSON.parse(ev.data);
        sources = parsed.sources || [];
        status = parsed.status || '';
        keyHoldings = parsed.keyHoldings || [];
      } else if (ev.event === 'done') {
        const parsed = JSON.parse(ev.data);
        fullText = parsed.fullText || fullText;
        sources = parsed.sources || sources;
        status = parsed.status || status;
        keyHoldings = parsed.keyHoldings || keyHoldings;
        structuredResponse = parsed.structuredResponse;
      }
    }

    const latencyMs = Date.now() - t0;
    const lower = fullText.toLowerCase();

    const jsonValid =
      structuredResponse &&
      typeof structuredResponse.status === 'string' &&
      typeof structuredResponse.answerMarkdown === 'string' &&
      Array.isArray(structuredResponse.citedDocIds);

    const statusPass = status === tc.expectedStatus;
    let sourcePass = false;
    let genPass = false;

    if (tc.category === 'POSITIVE_IK' || tc.category === 'POSITIVE_PORTAL') {
      sourcePass =
        sources.length > 0 &&
        sources.every(
          (s) =>
            typeof s.webViewLink === 'string' &&
            s.webViewLink.startsWith('http') &&
            !s.webViewLink.includes('indiacode.nic.in'),
        );
      const kws = tc.expectedKeywords || [];
      genPass = kws.filter((k) => lower.includes(k.toLowerCase())).length >= Math.min(2, kws.length);
    } else {
      sourcePass = sources.length === 0;
      const kws = tc.abstainKeywords || [];
      genPass = kws.some((k) => lower.includes(k.toLowerCase()));
    }

    const cpCount = await connection.db.collection('checkpoints').countDocuments({ thread_id: threadId });
    const ok = jsonValid && statusPass && sourcePass && genPass && cpCount > 0 && tokenChunks > 0;
    if (ok) passed++;

    console.log(
      `⏱️  Latency: ${latencyMs}ms (TTFT: ${firstTokenMs}ms, StreamChunks: ${tokenChunks}) | Status: ${status} | Cited Sources: ${sources.length} | Checkpoints: ${cpCount}`,
    );
    if (keyHoldings.length > 0) {
      console.log(`📌 Key Holding: ${keyHoldings[0]}`);
    }
    if (sources[0]) {
      console.log(`🔗 Top Source: ${sources[0].caseTitle} (${sources[0].court}) -> ${sources[0].webViewLink}`);
    }
    console.log(
      `✅ Checks -> JSON:${jsonValid} | Status:${statusPass} | Sources:${sourcePass} | Answer:${genPass} | MongoCP:${cpCount > 0} => ${ok ? 'PASSED' : 'FAILED'}`,
    );
    console.log(`Snippet: ${fullText.slice(0, 220).replace(/\n+/g, ' ')}...\n`);
  }

  console.log('====================================================');
  console.log(`   📊 SUMMARY: ${passed}/${TEST_CASES.length} PASSED`);
  console.log('====================================================');

  await app.close();
  process.exit(passed === TEST_CASES.length ? 0 : 1);
}

main().catch((err) => {
  console.error('Evaluation failed:', err);
  process.exit(1);
});
