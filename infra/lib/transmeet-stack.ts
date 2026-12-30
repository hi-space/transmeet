import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource, SqsDlq } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { EMBEDDING_MODEL, VECTOR_DIMENSIONS, VECTOR_INDEX } from '../lambda/archive/vectorConfig';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';
import * as bedrockagentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import { Construct } from 'constructs';
import * as path from 'path';

const WHISPER_ENDPOINT = 'whisper-large';
const TRANSLATION_MODEL_ID = 'global.openai.gpt-6-luna';
const BEDROCK_MODEL_ID = 'global.anthropic.claude-haiku-5-5';
// 회의가 끝난 뒤 겹치는 Notion 일정 중 하나를 고르는 모델. 대화 전체를 읽는다.
const SCHEDULE_MODEL_ID = 'global.anthropic.claude-opus-5-6';
// 회의에 태그 붙이기: Haiku 는 상관없는 태그까지 골라 Sonnet 을 쓴다 (2026-12-24 실제 회의 54건 비교)
const TAG_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';
// 흩어진 태그 묶기. 한 번만 쓰인 태그가 쌓이면 자동으로, 또는 사용자가 누를 때 부른다
const TIDY_MODEL_ID = 'global.anthropic.claude-opus-5-5';
const REGION = 'us-east-1';
const MEETINGS_TABLE = 'transmeet-meetings';
const SUMMARY_TEMPLATES_TABLE = 'transmeet-summary-templates';
const SUMMARY_SNAPSHOTS_TABLE = 'transmeet-summary-snapshots';
// 회의 대화(발언). 미팅 항목의 messages 리스트는 긴 미팅에서 400 KB 한도에 닿으므로 발언을 항목 단위로 별도 테이블에 둔다.
const MESSAGES_TABLE = 'transmeet-messages';
// Notion 연결(암호화한 토큰)과 회의별 저장 기록
const NOTION_TABLE = 'transmeet-notion';
const NOTION_FUNCTION = 'transmeet-notion';
// Notion 앱(팝업 연결) 정보. 비밀 값이라 CDK 가 만들지 않고 콘솔에서 넣는다.
const NOTION_OAUTH_PREFIX = '/transmeet/notion';
// 발행된 미팅 페이지 기록. 페이지 기록(수백 바이트)은 미팅 항목에 얹지 않고 별도 테이블에 둔다.
const PAGES_TABLE = 'transmeet-pages';
// 로그에 회의 내용이 섞여도 오래 남지 않게 한다
const LOG_RETENTION = logs.RetentionDays.ONE_MONTH;
const ROOT_DOMAIN = 'hi-yoo.com';
const APP_DOMAIN = 'transmeet.hi-yoo.com';
// 미팅 종료 메일 발신. hi-yoo.com 은 SES 도메인 identity(DKIM)로 인증한다.
const MAIL_FROM = 'TransMeet <no-reply@hi-yoo.com>';
const MAIL_FROM_DOMAIN = 'mail.hi-yoo.com';
const PAGE_AGENT_MODEL_ID = 'global.anthropic.claude-opus-5-5';
// Opus 5.5 가 Bedrock 에서 ServiceUnavailable 을 반복하는 동안(2026-10-08 수 시간 관측) 백엔드가 넘어가는 대체 모델.
// 백엔드 config.PAGE_AGENT_FALLBACK_MODEL_ID·agent/runtime/model.py ALLOWED_MODEL_IDS 와 같은 값이어야 한다.
const PAGE_AGENT_FALLBACK_MODEL_ID = 'global.anthropic.claude-opus-5';
// AgentCore Runtime 에 올리는 LangGraph 미팅 페이지 에이전트 (agent/runtime, 이미지는 cdk deploy 가 빌드·푸시)
const RUNTIME_NAME = 'transmeet_meeting_page';

export class TransmeetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const whisperStreamingEndpoint = this.node.tryGetContext('whisperStreamingEndpoint') || process.env.WHISPER_STREAMING_ENDPOINT || WHISPER_ENDPOINT;
    const whisperStreamingRegion = this.node.tryGetContext('whisperStreamingRegion') || process.env.WHISPER_STREAMING_REGION || REGION;
    const whisperStreamingEnabled = String(this.node.tryGetContext('whisperStreamingEnabled') ?? process.env.WHISPER_STREAMING_ENABLED ?? 'true') === 'true';
    const qwenAsrEndpoint = this.node.tryGetContext('qwenAsrEndpoint') || process.env.QWEN_ASR_ENDPOINT || 'transmeet-qwen3-asr';
    const nemotronAsrEndpoint = this.node.tryGetContext('nemotronAsrEndpoint') || process.env.NEMOTRON_ASR_ENDPOINT || 'transmeet-nemotron-asr';
    const qwenAsrRegion = this.node.tryGetContext('qwenAsrRegion') || process.env.QWEN_ASR_REGION || 'ap-northeast-2';
    const qwenStreamingEndpoint = this.node.tryGetContext('qwenStreamingEndpoint') || process.env.QWEN_STREAMING_ENDPOINT || 'transmeet-qwen-streaming';
    const qwenStreamingRegion = this.node.tryGetContext('qwenStreamingRegion') || process.env.QWEN_STREAMING_REGION || qwenAsrRegion;
    const qwenStreamingEnabled = String(this.node.tryGetContext('qwenStreamingEnabled') ?? process.env.QWEN_STREAMING_ENABLED ?? 'true') === 'true';
    const nemotronAsrRegion = this.node.tryGetContext('nemotronAsrRegion') || process.env.NEMOTRON_ASR_REGION || 'ap-northeast-2';
    const nemotronStreamingEndpoint = this.node.tryGetContext('nemotronStreamingEndpoint') || process.env.NEMOTRON_STREAMING_ENDPOINT || 'transmeet-nemotron-streaming';
    const nemotronStreamingRegion = this.node.tryGetContext('nemotronStreamingRegion') || process.env.NEMOTRON_STREAMING_REGION || 'ap-northeast-2';
    const nemotronStreamingEnabled = String(this.node.tryGetContext('nemotronStreamingEnabled') ?? process.env.NEMOTRON_STREAMING_ENABLED ?? 'true') === 'true';
    const qwenAsrComponent = this.node.tryGetContext('qwenAsrComponent') || process.env.QWEN_ASR_INFERENCE_COMPONENT || 'transmeet-qwen3-asr-ic-v2';
    const nemotronAsrComponent = this.node.tryGetContext('nemotronAsrComponent') || process.env.NEMOTRON_ASR_INFERENCE_COMPONENT || 'transmeet-nemotron-asr-ic-v2';
    const wsImageTag = this.node.tryGetContext('wsImageTag') || 'latest';
    const speechEndpoints = [
      { endpoint: WHISPER_ENDPOINT, region: REGION },
      { endpoint: whisperStreamingEndpoint, region: whisperStreamingRegion },
      { endpoint: qwenAsrEndpoint, region: qwenAsrRegion },
      { endpoint: qwenStreamingEndpoint, region: qwenStreamingRegion },
      { endpoint: nemotronAsrEndpoint, region: nemotronAsrRegion },
    ].filter(({ endpoint }) => Boolean(endpoint));

    // ─── DynamoDB Tables ───────────────────────────────────────────────────────

    const meetingsTable = new dynamodb.Table(this, 'MeetingsTable', {
      tableName: MEETINGS_TABLE,
      partitionKey: { name: 'meetingId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // GSI for listing meetings by creation date
    meetingsTable.addGlobalSecondaryIndex({
      indexName: 'createdAt-index',
      partitionKey: { name: 'status', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
    });

    // 사용자별 목록. 정렬 키를 두지 않는다 — createdAt 이 없는 과거 항목도 인덱스에서 빠지지 않게 하고 정렬은 Lambda 가 한다.
    meetingsTable.addGlobalSecondaryIndex({
      indexName: 'userId-index',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['title', 'createdAt', 'status', 'messageCount'],
    });

    // 회의 대화. 미팅 하나의 발언을 sk 로 정렬해 항목마다 저장한다.
    const messagesTable = new dynamodb.Table(this, 'MessagesTable', {
      tableName: MESSAGES_TABLE,
      partitionKey: { name: 'meetingId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const archiveTable = new dynamodb.Table(this, 'ArchiveTable', {
      stream: dynamodb.StreamViewType.KEYS_ONLY,
      partitionKey: { name: 'meetingId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 사용자별 태그 이름 규칙 (합치기·이름 바꾸기·빼기)
    const tagRulesTable = new dynamodb.Table(this, 'ArchiveTagRules', {
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const vectorTable = new dynamodb.Table(this, 'ArchivePassages', {
      partitionKey: { name: 'meetingId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'chunkId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    // The pinned CDK L2 predates CloudFormation's VectorIndexes property.
    const passagesResource = vectorTable.node.defaultChild as dynamodb.CfnTable;
    passagesResource.addPropertyOverride('AttributeDefinitions', ['meetingId', 'chunkId', 'userId'].map(
      (AttributeName) => ({ AttributeName, AttributeType: 'S' })
    ));
    passagesResource.addPropertyOverride('VectorIndexes', [{
      IndexName: VECTOR_INDEX, Dimensions: VECTOR_DIMENSIONS, DistanceFunction: 'COSINE',
      VectorAttribute: { AttributeName: 'embedding' },
      SearchSchema: [
        { AttributeName: 'userId', SearchSchemaElementType: 'HASH' },
        { AttributeName: 'meetingId', SearchSchemaElementType: 'INLINE_FILTER' },
      ],
      Projection: { ProjectionType: 'ALL' },
    }]);

    const pagesTable = new dynamodb.Table(this, 'PagesTable', {
      tableName: PAGES_TABLE,
      partitionKey: { name: 'meetingId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 내 양식(사용자별 요약 프롬프트). 회의는 고를 때 사본을 갖고 가므로 요약 생성 경로는 이 테이블을 읽지 않는다.
    const summaryTemplatesTable = new dynamodb.Table(this, 'SummaryTemplatesTable', {
      tableName: SUMMARY_TEMPLATES_TABLE,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'templateId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Notion 연결과 회의별 저장 기록. 연결을 해제하면 토큰이 백업에도 남지 않도록 시점 복구를 켜지 않는다.
    const notionTable = new dynamodb.Table(this, 'NotionTable', {
      tableName: NOTION_TABLE,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 회의가 고른 내 양식의 사본(meetingId 키). 회의 항목은 발언 전체를 담아 400 KB 한도에 가까우므로 따로 둔다.
    const summarySnapshotsTable = new dynamodb.Table(this, 'SummarySnapshotsTable', {
      tableName: SUMMARY_SNAPSHOTS_TABLE,
      partitionKey: { name: 'meetingId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // ─── Cognito ────────────────────────────────────────────────────────────────
    // REST Authorizer 와 WebSocket 백엔드(토큰 검증)가 쓰므로 둘보다 먼저 만든다.

    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'transmeet-users',
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      autoVerify: { email: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      userInvitation: {
        emailSubject: 'TransMeet 사용 초대',
        emailBody: `<p>TransMeet에 초대되었습니다.</p>
<p><a href="https://${APP_DOMAIN}">TransMeet에 로그인하기</a></p>
<p>로그인 이메일: {username}<br>임시 비밀번호: {####}</p>
<p>7일 이내에 로그인한 뒤, 앞으로 사용할 비밀번호를 8자 이상으로 정해 주세요. 특수문자는 필수가 아닙니다.</p>
<p>로그인 후 설정 → 계정에서 이메일을 인증해 두면 비밀번호를 잊었을 때 직접 재설정할 수 있습니다.</p>`,
      },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: false,
        requireUppercase: false,
        requireDigits: false,
        requireSymbols: false,
        tempPasswordValidity: cdk.Duration.days(7),
      },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const userPoolClient = userPool.addClient('WebClient', {
      authFlows: { userSrp: true },
      preventUserExistenceErrors: true,
    });

    // ─── IAM Role (REST Lambda functions only) ──────────────────────────────────

    const lambdaRole = new iam.Role(this, 'LambdaRole', {
      roleName: 'transmeet-lambda-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AWSLambdaBasicExecutionRole'
        ),
      ],
    });

    // Bedrock — allow both foundation models and cross-region inference profiles (global.*)
    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
        ],
        resources: [
          `arn:aws:bedrock:*::foundation-model/*`,
          `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
        ],
      })
    );

    // Polly
    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['polly:SynthesizeSpeech'],
        resources: ['*'],
      })
    );

    // DynamoDB
    meetingsTable.grantReadWriteData(lambdaRole);
    pagesTable.grantReadWriteData(lambdaRole);
    summaryTemplatesTable.grantReadWriteData(lambdaRole);
    summarySnapshotsTable.grantReadWriteData(lambdaRole);
    messagesTable.grantReadWriteData(lambdaRole);
    // 회의를 지울 때 Notion 저장 기록도 지운다. 읽기 권한은 주지 않는다.
    notionTable.grant(lambdaRole, 'dynamodb:DeleteItem');

    // ─── Shared Lambda Config ───────────────────────────────────────────────────

    const commonEnv: Record<string, string> = {
      MEETINGS_TABLE: meetingsTable.tableName,
      PAGES_TABLE: pagesTable.tableName,
      SUMMARY_TEMPLATES_TABLE: summaryTemplatesTable.tableName,
      SUMMARY_SNAPSHOTS_TABLE: summarySnapshotsTable.tableName,
      MESSAGES_TABLE: messagesTable.tableName,
      NOTION_TABLE: notionTable.tableName,
      WHISPER_ENDPOINT,
      BEDROCK_MODEL_ID,
      REGION,
    };

    const commonNodejsFunctionProps = {
      role: lambdaRole,
      environment: commonEnv,
      runtime: lambda.Runtime.NODEJS_22_X,
      bundling: {
        minify: true,
        sourceMap: false,
        externalModules: [],
      },
      logRetention: LOG_RETENTION,
    };

    // ─── Lambda Functions (REST only) ───────────────────────────────────────────

    const meetingsFn = new NodejsFunction(this, 'MeetingsFn', {
      functionName: 'transmeet-meetings',
      entry: path.join(__dirname, '../lambda/meetings/index.ts'),
      timeout: cdk.Duration.seconds(15),
      // 기본 128MB 는 vCPU 의 약 1/14 이라 SDK 처리만으로 웜 평균 450ms·콜드 1.5s 가 걸렸다(2026-11-01 실측).
      // CPU 는 메모리에 비례하므로 올리면 목록·회의 열기가 빨라지고, 실행 시간이 줄어 비용은 비슷하다.
      memorySize: 1024,
      ...commonNodejsFunctionProps,
    });

    meetingsFn.addEnvironment('ARCHIVE_TABLE', archiveTable.tableName);
    archiveTable.grant(meetingsFn, 'dynamodb:DeleteItem');

    const archiveEnv = {
      MEETINGS_TABLE: meetingsTable.tableName,
      MESSAGES_TABLE: messagesTable.tableName,
      ARCHIVE_TABLE: archiveTable.tableName,
      VECTOR_TABLE: vectorTable.tableName,
      TAG_RULES_TABLE: tagRulesTable.tableName,
    };
    const vectorWorker = new NodejsFunction(this, 'ArchivePassageIndexer', {
      entry: path.join(__dirname, '../lambda/archive/indexPassages.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(10),
      memorySize: 1024,
      bundling: commonNodejsFunctionProps.bundling,
      logRetention: LOG_RETENTION,
      environment: { ...archiveEnv, BEDROCK_MODEL_ID, TAG_MODEL_ID, TIDY_MODEL_ID },
    });
    meetingsTable.grant(vectorWorker, 'dynamodb:GetItem', 'dynamodb:Query');
    messagesTable.grant(vectorWorker, 'dynamodb:Query');
    archiveTable.grant(vectorWorker, 'dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:ConditionCheckItem', 'dynamodb:UpdateItem');
    vectorTable.grant(vectorWorker, 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem');
    vectorWorker.addEventSource(new DynamoEventSource(archiveTable, {
      startingPosition: lambda.StartingPosition.TRIM_HORIZON, batchSize: 1,
      retryAttempts: 5, onFailure: new SqsDlq(new sqs.Queue(this, 'ArchiveIndexFailures', {retentionPeriod: cdk.Duration.days(14)})),
    }));

    const archiveFn = new NodejsFunction(this, 'ArchiveFn', {
      entry: path.join(__dirname, '../lambda/archive/index.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(28),
      memorySize: 1024,
      bundling: commonNodejsFunctionProps.bundling,
      logRetention: LOG_RETENTION,
      environment: { ...archiveEnv, BEDROCK_MODEL_ID, TIDY_MODEL_ID, ANSWER_MODEL_ID: TAG_MODEL_ID },
    });
    const embeddingArn = this.formatArn({ service: 'bedrock', account: '', resource: 'foundation-model', resourceName: EMBEDDING_MODEL });
    for (const fn of [vectorWorker, archiveFn]) {
      fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: [embeddingArn] }));
    }
    // 회의 주제는 색인 작업자가 Haiku 로 정한다. global 프로필은 여러 리전의 기반 모델로 라우팅된다.
    vectorWorker.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: [
        `arn:aws:bedrock:*:${this.account}:inference-profile/${BEDROCK_MODEL_ID}`,
        `arn:aws:bedrock:*::foundation-model/${BEDROCK_MODEL_ID.replace('global.', '')}*`,
      ],
    }));
    tagRulesTable.grant(vectorWorker, 'dynamodb:GetItem', 'dynamodb:PutItem');
    tagRulesTable.grant(archiveFn, 'dynamodb:GetItem', 'dynamodb:PutItem');
    for (const [fn, model] of [
      [vectorWorker, TAG_MODEL_ID], [vectorWorker, TIDY_MODEL_ID], [archiveFn, TIDY_MODEL_ID],
      // 보관함 질문(기간 읽기, 답변)과 그룹 추천
      [archiveFn, BEDROCK_MODEL_ID], [archiveFn, TAG_MODEL_ID],
    ] as const) {
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:aws:bedrock:*:${this.account}:inference-profile/${model}`,
          `arn:aws:bedrock:*::foundation-model/${model.replace('global.', '')}*`,
        ],
      }));
    }
    archiveFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:SearchVectors'], resources: [`${vectorTable.tableArn}/index/${VECTOR_INDEX}`],
    }));
    meetingsTable.grantReadData(archiveFn);
    meetingsTable.grant(archiveFn, 'dynamodb:ConditionCheckItem');
    messagesTable.grantReadData(archiveFn);
    archiveTable.grant(archiveFn, 'dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem');

    const summarizeFn = new NodejsFunction(this, 'SummarizeFn', {
      functionName: 'transmeet-summarize',
      entry: path.join(__dirname, '../lambda/summarize/index.ts'),
      timeout: cdk.Duration.minutes(5),
      ...commonNodejsFunctionProps,
      environment: {
        ...commonEnv,
        // 요약 모델. WebSocket 경로(backend config.SUMMARY_MODEL_ID)와 같은 최신 Opus.
        SUMMARIZE_MODEL_ID: 'global.anthropic.claude-opus-5-5',
      },
    });

    const ttsFn = new NodejsFunction(this, 'TtsFn', {
      functionName: 'transmeet-tts',
      entry: path.join(__dirname, '../lambda/tts/index.ts'),
      timeout: cdk.Duration.seconds(30),
      ...commonNodejsFunctionProps,
      environment: { ...commonEnv, BEDROCK_MODEL_ID: TRANSLATION_MODEL_ID },
    });

    // ─── REST API ───────────────────────────────────────────────────────────────

    const restApi = new apigateway.RestApi(this, 'RestApi', {
      restApiName: 'transmeet-api',
      deployOptions: {
        stageName: 'prod',
        loggingLevel: apigateway.MethodLoggingLevel.ERROR,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
        allowHeaders: ['Content-Type', 'Authorization'],
      },
    });

    // 모든 메서드가 Cognito ID 토큰을 요구한다. Lambda 는 claims.sub 로 미팅 소유자를 가린다.
    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(this, 'RestAuthorizer', {
      cognitoUserPools: [userPool],
    });
    const authed: apigateway.MethodOptions = {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    };

    // Authorizer 가 거절한 401 에도 CORS 헤더가 있어야 브라우저가 CORS 오류 대신 401 을 본다.
    for (const type of [apigateway.ResponseType.DEFAULT_4XX, apigateway.ResponseType.DEFAULT_5XX]) {
      restApi.addGatewayResponse(`Cors${type.responseType}`, {
        type,
        responseHeaders: { 'Access-Control-Allow-Origin': "'*'" },
      });
    }

    const meetingsIntegration = new apigateway.LambdaIntegration(meetingsFn);
    const summarizeIntegration = new apigateway.LambdaIntegration(summarizeFn);
    const ttsIntegration = new apigateway.LambdaIntegration(ttsFn);

    const archiveIntegration = new apigateway.LambdaIntegration(archiveFn);
    const archiveResource = restApi.root.addResource('archive');
    archiveResource.addMethod('GET', archiveIntegration, authed);
    // 지난 회의에 질문 · 그룹 추천
    archiveResource.addResource('ask').addMethod('POST', archiveIntegration, authed);
    archiveResource.addResource('groups').addMethod('POST', archiveIntegration, authed);
    // GET 태그 이름 규칙 · PUT 규칙 저장 · POST AI 정리안
    const archiveTagsResource = archiveResource.addResource('tags');
    archiveTagsResource.addMethod('GET', archiveIntegration, authed);
    archiveTagsResource.addMethod('PUT', archiveIntegration, authed);
    archiveTagsResource.addMethod('POST', archiveIntegration, authed);

    // /meetings
    const meetingsResource = restApi.root.addResource('meetings');
    meetingsResource.addMethod('GET', meetingsIntegration, authed);
    meetingsResource.addMethod('POST', meetingsIntegration, authed);

    // /meetings/{id}
    const meetingResource = meetingsResource.addResource('{id}');
    meetingResource.addMethod('GET', meetingsIntegration, authed);
    meetingResource.addMethod('DELETE', meetingsIntegration, authed);
    // 대화만 따로 — 회의 열기는 요약을 먼저(?messages=0) 띄우고 대화를 이 경로로 동시에 받는다.
    const messagesResource = meetingResource.addResource('messages');
    messagesResource.addMethod('GET', meetingsIntegration, authed);
    messagesResource.addMethod('POST', meetingsIntegration, authed);
    messagesResource.addMethod('PUT', meetingsIntegration, authed);
    // 내 메모 수정·삭제
    const messageResource = messagesResource.addResource('{messageId}');
    messageResource.addMethod('PUT', meetingsIntegration, authed);
    messageResource.addMethod('DELETE', meetingsIntegration, authed);

    // /meetings/{id}/summarize
    meetingResource.addResource('summarize').addMethod(
      'POST',
      summarizeIntegration,
      authed
    );

    // /meetings/{id}/title
    const titleResource = meetingResource.addResource('title');
    titleResource.addMethod('POST', meetingsIntegration, authed);
    titleResource.addMethod('PUT', meetingsIntegration, authed);

    // /meetings/{id}/summary-style — selection is saved without invoking a model
    meetingResource.addResource('summary-style').addMethod('PUT', meetingsIntegration, authed);
    // /meetings/{id}/page-style — 다음 페이지(종료 시 자동 생성 포함)의 스타일
    // /meetings/{id}/page — GET 본문 · PUT 공유 켜기/끄기
    const meetingPageResource = meetingResource.addResource('page');
    meetingPageResource.addMethod('GET', meetingsIntegration, authed);
    meetingPageResource.addMethod('PUT', meetingsIntegration, authed);
    meetingResource.addResource('page-style').addMethod('PUT', meetingsIntegration, authed);

    // /tts
    // /meetings/{id}/tags — 사용자가 고친 태그
    meetingResource.addResource('tags').addMethod('PUT', meetingsIntegration, authed);

    restApi.root.addResource('tts').addMethod('POST', ttsIntegration, authed);

    // /me/email — 미팅 종료 메일 수신 주소 인증(SES 개별 identity)
    // 전용 역할: SES identity 생성·삭제 권한을 다른 REST Lambda 와 공유하지 않는다.
    const emailRole = new iam.Role(this, 'EmailLambdaRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    emailRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ses:GetEmailIdentity', 'ses:CreateEmailIdentity', 'ses:DeleteEmailIdentity'],
        resources: [`arn:aws:ses:${REGION}:${this.account}:identity/*`],
      })
    );
    emailRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['ses:GetAccount'], resources: ['*'] })
    );
    // 발신 도메인 identity 는 CDK 만 관리한다 — 코드 실수로 지워지면 메일 발송이 통째로 멈춘다
    emailRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ['ses:CreateEmailIdentity', 'ses:DeleteEmailIdentity'],
        resources: [
          `arn:aws:ses:${REGION}:${this.account}:identity/${ROOT_DOMAIN}`,
          `arn:aws:ses:${REGION}:${this.account}:identity/*.${ROOT_DOMAIN}`,
        ],
      })
    );
    const emailFn = new NodejsFunction(this, 'EmailFn', {
      functionName: 'transmeet-email',
      entry: path.join(__dirname, '../lambda/email/index.ts'),
      timeout: cdk.Duration.seconds(10),
      ...commonNodejsFunctionProps,
      role: emailRole,
    });
    const emailIntegration = new apigateway.LambdaIntegration(emailFn);
    const meResource = restApi.root.addResource('me');
    const meEmailResource = meResource.addResource('email');
    meEmailResource.addMethod('GET', emailIntegration, authed);
    meEmailResource.addResource('verify').addMethod('POST', emailIntegration, authed);

    // /me/summary-templates — 내 양식 CRUD
    const summaryTemplatesFn = new NodejsFunction(this, 'SummaryTemplatesFn', {
      functionName: 'transmeet-summary-templates',
      entry: path.join(__dirname, '../lambda/summary-templates/index.ts'),
      timeout: cdk.Duration.seconds(10),
      ...commonNodejsFunctionProps,
    });
    const summaryTemplatesIntegration = new apigateway.LambdaIntegration(summaryTemplatesFn);
    const summaryTemplatesResource = meResource.addResource('summary-templates');
    summaryTemplatesResource.addMethod('GET', summaryTemplatesIntegration, authed);
    summaryTemplatesResource.addMethod('POST', summaryTemplatesIntegration, authed);
    const summaryTemplateResource = summaryTemplatesResource.addResource('{templateId}');
    summaryTemplateResource.addMethod('PUT', summaryTemplatesIntegration, authed);
    summaryTemplateResource.addMethod('DELETE', summaryTemplatesIntegration, authed);

    // /me/notion · /meetings/{id}/notion — 회의록을 사용자의 Notion 에 저장
    // 전용 역할: 토큰 복호화는 이 Lambda 만 할 수 있다.
    const notionRole = new iam.Role(this, 'NotionLambdaRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    const notionKey = new kms.Key(this, 'NotionTokenKey', {
      description: 'TransMeet: Notion access tokens',
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    notionKey.grantEncryptDecrypt(notionRole);
    notionTable.grantReadWriteData(notionRole);
    // 회의 소유자 확인
    meetingsTable.grant(notionRole, 'dynamodb:GetItem', 'dynamodb:ConditionCheckItem', 'dynamodb:UpdateItem');
    notionRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: [BEDROCK_MODEL_ID, SCHEDULE_MODEL_ID].flatMap((modelId) => [
        `arn:aws:bedrock:*:${this.account}:inference-profile/${modelId}`,
        `arn:aws:bedrock:*::foundation-model/${modelId.replace('global.', '')}*`,
      ]),
    }));
    // 오래 걸리는 쓰기는 자기 자신을 비동기로 불러 처리한다 (함수 ARN 을 참조하면 순환이 생긴다)
    notionRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['lambda:InvokeFunction'],
        resources: [`arn:aws:lambda:${REGION}:${this.account}:function:${NOTION_FUNCTION}`],
      })
    );
    notionRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameters'],
        resources: [`arn:aws:ssm:${REGION}:${this.account}:parameter${NOTION_OAUTH_PREFIX}/*`],
      })
    );
    const notionFn = new NodejsFunction(this, 'NotionFn', {
      functionName: NOTION_FUNCTION,
      entry: path.join(__dirname, '../lambda/notion/index.ts'),
      timeout: cdk.Duration.minutes(10),
      memorySize: 512,
      // 다시 실행하면 같은 회의록이 두 번 들어간다
      retryAttempts: 0,
      ...commonNodejsFunctionProps,
      role: notionRole,
      environment: {
        REGION,
        MEETINGS_TABLE: meetingsTable.tableName,
        NOTION_TABLE: notionTable.tableName,
        BEDROCK_MODEL_ID,
        SCHEDULE_MODEL_ID,
        NOTION_KEY_ID: notionKey.keyArn,
        NOTION_OAUTH_PREFIX,
      },
    });
    summarizeFn.addEnvironment('NOTION_FUNCTION', NOTION_FUNCTION);
    notionFn.grantInvoke(summarizeFn);
    meetingsFn.addEnvironment('NOTION_FUNCTION', NOTION_FUNCTION);
    notionFn.grantInvoke(meetingsFn);
    const notionIntegration = new apigateway.LambdaIntegration(notionFn);
    const meNotionResource = meResource.addResource('notion');
    for (const method of ['GET', 'PUT', 'DELETE']) {
      meNotionResource.addMethod(method, notionIntegration, authed);
    }
    meNotionResource.addResource('pages').addMethod('GET', notionIntegration, authed);
    const notionOAuthResource = meNotionResource.addResource('oauth');
    notionOAuthResource.addMethod('POST', notionIntegration, authed);
    notionOAuthResource.addMethod('PUT', notionIntegration, authed);
    const meetingNotionResource = meetingResource.addResource('notion');
    meetingNotionResource.addMethod('GET', notionIntegration, authed);
    meetingNotionResource.addMethod('POST', notionIntegration, authed);
    meetingNotionResource.addMethod('PUT', notionIntegration, authed);
    const scheduleResource = meetingNotionResource.addResource('schedule');
    for (const method of ['GET', 'POST', 'PUT']) scheduleResource.addMethod(method, notionIntegration, authed);

    // ─── S3 + CloudFront (Frontend Hosting) ────────────────────────────────────

    const frontendBucket = new s3.Bucket(this, 'FrontendBucket', {
      bucketName: `transmeet-frontend-${this.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const oai = new cloudfront.OriginAccessIdentity(this, 'OAI', {
      comment: 'TransMeet frontend OAI',
    });
    frontendBucket.grantRead(oai);

    // ─── Meeting pages bucket ───────────────────────────────────────────────────

    const pagesBucket = new s3.Bucket(this, 'MeetingPagesBucket', {
      bucketName: `transmeet-meeting-pages-${this.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    pagesBucket.grantRead(oai);
    // 미팅 삭제(REST DELETE) 때 페이지 기록과 함께 발행된 HTML 도 지운다
    pagesBucket.grantDelete(lambdaRole);
    // 소유자에게 본문을 주고(GET /page), 공유할 때 drafts/ → p/ 로 복사한다
    pagesBucket.grantRead(lambdaRole);
    pagesBucket.grantPut(lambdaRole);
    meetingsFn.addEnvironment('PAGES_BUCKET', pagesBucket.bucketName);

    // ─── Meeting audio bucket ──────────────────────────────────────────────────
    // 녹음 구간(PCM)과 합친 MP3. 페이지 버킷과 달리 CloudFront 로 공개하지 않고 서명 URL 로만 내려준다.
    const audioBucket = new s3.Bucket(this, 'MeetingAudioBucket', {
      bucketName: `transmeet-meeting-audio-${this.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      // 파일 가져오기: 브라우저가 서명 URL 로 meetings/{id}/imports/ 에 직접 PUT 한다.
      // 앱은 커스텀 도메인과 CloudFront 기본 도메인 둘 다로 열린다.
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: [`https://${APP_DOMAIN}`, 'https://*.cloudfront.net', 'http://localhost:3000'],
          allowedHeaders: ['content-type'],
          maxAge: 3000,
        },
      ],
    });
    // 미팅 삭제 때 그 미팅의 오디오도 지운다 — 목록·삭제만, 읽기는 주지 않는다
    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [audioBucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': ['meetings/*'] } },
      })
    );
    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:DeleteObject'],
        resources: [audioBucket.arnForObjects('meetings/*')],
      })
    );
    meetingsFn.addEnvironment('AUDIO_BUCKET', audioBucket.bucketName);
    notionFn.addEnvironment('AUDIO_BUCKET', audioBucket.bucketName);
    notionRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [audioBucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': ['meetings/*/parts/'] } },
    }));


    // ─── Route53 + ACM (custom domain) ─────────────────────────────────────────

    const hostedZone = route53.HostedZone.fromLookup(this, 'HostedZone', {
      domainName: ROOT_DOMAIN,
    });

    // ─── SES: 발신 도메인 ───────────────────────────────────────────────────────
    // Route53 호스티드 존에 Easy DKIM CNAME 과 MAIL FROM(MX/SPF) 레코드를 CDK 가 만든다.
    // amazon.com 같은 사내 메일은 DKIM·SPF·DMARC 가 맞지 않으면 격리하므로 셋 다 둔다.
    new ses.EmailIdentity(this, 'MailDomainIdentity', {
      identity: ses.Identity.publicHostedZone(hostedZone),
      mailFromDomain: MAIL_FROM_DOMAIN,
    });
    new route53.TxtRecord(this, 'MailDmarcRecord', {
      zone: hostedZone,
      recordName: '_dmarc',
      values: ['v=DMARC1; p=none;'],
    });

    const certificate = new acm.Certificate(this, 'FrontendCertificate', {
      domainName: APP_DOMAIN,
      validation: acm.CertificateValidation.fromDns(hostedZone),
    });

    // 모델이 쓴 글에 바깥 이미지가 섞여도 브라우저가 부르지 않게 한다(회의 내용을 주소에 실어 보내는 길).
    // 스크립트·연결 대상은 제한하지 않는다 — 앱이 Cognito·API·기기 번역 모델 등 여러 곳에 연결한다.
    const appHeadersPolicy = new cloudfront.ResponseHeadersPolicy(this, 'AppHeadersPolicy', {
      comment: 'TransMeet app: no external images, no framing by other sites',
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy:
            "img-src 'self' data: blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
          override: true,
        },
        contentTypeOptions: { override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        strictTransportSecurity: { accessControlMaxAge: cdk.Duration.days(365), override: true },
      },
    });

    const distribution = new cloudfront.Distribution(
      this,
      'FrontendDistribution',
      {
        comment: 'TransMeet frontend',
        domainNames: [APP_DOMAIN],
        certificate,
        defaultBehavior: {
          functionAssociations: [{
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
            function: new cloudfront.Function(this, 'ArchivePageRoute', {
              code: cloudfront.FunctionCode.fromInline(`function handler(event) {
                var request = event.request;
                if (request.uri === '/archive/' || request.uri === '/archive') request.uri = '/archive/index.html';
                return request;
              }`),
            }),
          }],
          origin: new origins.S3Origin(frontendBucket, {
            originAccessIdentity: oai,
          }),
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: appHeadersPolicy,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        },
        defaultRootObject: 'index.html',
        errorResponses: [
          {
            httpStatus: 404,
            responseHttpStatus: 200,
            responsePagePath: '/index.html',
          },
        ],
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      }
    );

    // Notion 이 돌려보낼 수 있는 앱 주소. Notion 앱의 Redirect URI 에도 같은 주소를 등록한다.
    notionFn.addEnvironment(
      'APP_ORIGINS',
      `https://${APP_DOMAIN},https://${distribution.distributionDomainName}`
    );

    new route53.ARecord(this, 'FrontendAliasRecord', {
      zone: hostedZone,
      recordName: APP_DOMAIN,
      target: route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(distribution)
      ),
    });

    // ─── ECR ────────────────────────────────────────────────────────────────────

    const ecrRepo = new ecr.Repository(this, 'WsBackendRepo', {
      repositoryName: 'transmeet-ws-backend',
      lifecycleRules: [{ maxImageCount: 5 }],
    });

    // ─── VPC + ECS Cluster ──────────────────────────────────────────────────────

    const vpc = ec2.Vpc.fromLookup(this, 'DefaultVpc', { isDefault: true });

    const cluster = new ecs.Cluster(this, 'WsCluster', {
      clusterName: 'transmeet-ws-cluster',
      vpc,
    });

    // ─── ECS Task Role ──────────────────────────────────────────────────────────

    const wsTaskRole = new iam.Role(this, 'WsTaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    notionFn.grantInvoke(wsTaskRole);
    // 직접 입력한 문장의 음성 (backend/app/ws_handler.py _handle_tts_request)
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['polly:SynthesizeSpeech'], resources: ['*'] })
    );
    // 샌드박스가 풀린 계정이면 수신자 인증을 건너뛴다 (backend/app/mailer.py)
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['ses:GetAccount'], resources: ['*'] })
    );
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sagemaker:InvokeEndpoint', 'sagemaker:DescribeEndpoint'],
        resources: speechEndpoints.map(
          ({ endpoint, region }) => `arn:aws:sagemaker:${region}:${this.account}:endpoint/${endpoint}`
        ),
      })
    );
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        // The live HTTP/2 runtime also checks InvokeEndpoint on this same ARN.
        actions: ['sagemaker:InvokeEndpoint', 'sagemaker:InvokeEndpointWithBidirectionalStream', 'sagemaker:DescribeEndpoint'],
        resources: [
          `arn:aws:sagemaker:${whisperStreamingRegion}:${this.account}:endpoint/${whisperStreamingEndpoint}`,
          `arn:aws:sagemaker:${nemotronStreamingRegion}:${this.account}:endpoint/${nemotronStreamingEndpoint}`,
          `arn:aws:sagemaker:${qwenStreamingRegion}:${this.account}:endpoint/${qwenStreamingEndpoint}`,
        ],
      })
    );
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'sagemaker:DescribeInferenceComponent',
          'sagemaker:UpdateInferenceComponentRuntimeConfig',
        ],
        resources: [
          { component: qwenAsrComponent, region: qwenAsrRegion },
          { component: nemotronAsrComponent, region: nemotronAsrRegion },
        ].map(
          ({ component, region }) => `arn:aws:sagemaker:${region}:${this.account}:inference-component/${component}`
        ),
      })
    );
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': 'TransMeet/STT' } },
      })
    );

    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
        ],
        resources: [
          `arn:aws:bedrock:*::foundation-model/*`,
          `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
        ],
      })
    );

    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['transcribe:StartStreamTranscription'],
        resources: ['*'],
      })
    );
    // 파일 가져오기: 올린 오디오를 배치 작업으로 받아쓴다 (입력·출력은 오디오 버킷, 위 grantReadWrite)
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'transcribe:StartTranscriptionJob',
          'transcribe:GetTranscriptionJob',
          'transcribe:DeleteTranscriptionJob',
        ],
        resources: ['*'],
      })
    );

    meetingsTable.grantReadWriteData(wsTaskRole);
    pagesTable.grantReadWriteData(wsTaskRole);
    // 요약은 사본만 읽는다(양식 테이블 권한은 주지 않는다)
    summarySnapshotsTable.grantReadData(wsTaskRole);
    messagesTable.grantReadWriteData(wsTaskRole);
    archiveTable.grant(wsTaskRole, 'dynamodb:DeleteItem');

    // ─── AgentCore Gateway: Web Search connector ───────────────────────────────

    const gatewayRole = new iam.Role(this, 'WebSearchGatewayRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
    });
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeGateway'],
        resources: [`arn:aws:bedrock-agentcore:${REGION}:${this.account}:gateway/*`],
      })
    );
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeWebSearch'],
        resources: [`arn:aws:bedrock-agentcore:${REGION}:aws:tool/web-search.v1`],
      })
    );

    const webSearchGateway = new cdk.CfnResource(this, 'WebSearchGateway', {
      type: 'AWS::BedrockAgentCore::Gateway',
      properties: {
        Name: 'transmeet-web-search',
        Description: 'Web Search Tool connector for the meeting page agent',
        AuthorizerType: 'AWS_IAM',
        ProtocolType: 'MCP',
        RoleArn: gatewayRole.roleArn,
      },
    });
    const webSearchGatewayArn = webSearchGateway.getAtt('GatewayArn').toString();

    const webSearchTarget = new cdk.CfnResource(this, 'WebSearchTarget', {
      type: 'AWS::BedrockAgentCore::GatewayTarget',
      properties: {
        GatewayIdentifier: webSearchGateway.getAtt('GatewayIdentifier').toString(),
        Name: 'web-search-tool',
        TargetConfiguration: {
          Mcp: {
            Connector: {
              // 커넥터 버전은 CloudFormation 에 항목이 없어 배포 뒤 infra/scripts/pin-web-search.py 가 맞춘다
              Source: { ConnectorId: 'web-search' },
              Configurations: [{ Name: 'WebSearch', ParameterValues: {} }],
            },
          },
        },
        CredentialProviderConfigurations: [
          { CredentialProviderType: 'GATEWAY_IAM_ROLE' },
        ],
      },
    });
    webSearchTarget.addDependency(webSearchGateway);

    // ─── Meeting page agent: container image + Runtime execution role ─────────

    const agentImage = new ecr_assets.DockerImageAsset(this, 'MeetingPageAgentImage', {
      directory: path.join(__dirname, '../../agent'),
      platform: ecr_assets.Platform.LINUX_ARM64,
      exclude: ['.venv', '.page-backup', 'evals', 'samples', 'tests', 'scripts', 'harness', '.pytest_cache', '**/__pycache__'],
    });

    const runtimeRole = new iam.Role(this, 'RuntimeExecutionRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
    });
    runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'BedrockModelInvocation',
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        // 에이전트가 쓰는 모델만 허용: 교차 리전 추론 프로필(global./us.) + 프로필이 라우팅하는 리전별 기반 모델
        resources: [PAGE_AGENT_MODEL_ID, PAGE_AGENT_FALLBACK_MODEL_ID].flatMap((modelId) => [
          `arn:aws:bedrock:*:${this.account}:inference-profile/${modelId}`,
          `arn:aws:bedrock:*::foundation-model/${modelId.replace(/^(us|global)\./, '')}*`,
        ]),
      })
    );
    runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'EcrImagePull',
        actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchCheckLayerAvailability'],
        resources: [agentImage.repository.repositoryArn],
      })
    );
    runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'EcrAuth',
        actions: ['ecr:GetAuthorizationToken'],
        resources: ['*'],
      })
    );
    runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'Observability',
        actions: [
          'xray:PutTraceSegments',
          'xray:PutTelemetryRecords',
          'xray:GetSamplingRules',
          'xray:GetSamplingTargets',
          'logs:CreateLogGroup',
          'logs:CreateLogStream',
          'logs:PutLogEvents',
          'logs:DescribeLogStreams',
          'logs:DescribeLogGroups',
          'logs:PutResourcePolicy',
        ],
        resources: ['*'],
      })
    );
    runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'CloudWatchMetrics',
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': 'bedrock-agentcore' } },
      })
    );
    runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WorkloadIdentity',
        actions: [
          'bedrock-agentcore:GetWorkloadAccessToken',
          'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
          'bedrock-agentcore:GetWorkloadAccessTokenForUserId',
        ],
        resources: [
          `arn:aws:bedrock-agentcore:${REGION}:${this.account}:workload-identity-directory/default`,
          `arn:aws:bedrock-agentcore:${REGION}:${this.account}:workload-identity-directory/default/workload-identity/${RUNTIME_NAME}-*`,
        ],
      })
    );
    runtimeRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WebSearchGateway',
        actions: ['bedrock-agentcore:InvokeGateway'],
        resources: [webSearchGatewayArn],
      })
    );
    // 발행은 에이전트가 직접 한다: pages 버킷 쓰기·삭제(이전 페이지 교체) + 페이지 테이블 기록.
    // 미팅 테이블은 존재 확인(TransactWriteItems 의 ConditionCheck)만 — 미팅 항목은 쓰지 않는다.
    pagesBucket.grantPut(runtimeRole);
    pagesBucket.grantDelete(runtimeRole);
    meetingsTable.grant(runtimeRole, 'dynamodb:ConditionCheckItem');
    pagesTable.grant(runtimeRole, 'dynamodb:GetItem', 'dynamodb:PutItem');

    // ─── AgentCore Runtime ─────────────────────────────────────────────────────

    const runtime = new bedrockagentcore.CfnRuntime(this, 'MeetingPageRuntime', {
      agentRuntimeName: RUNTIME_NAME,
      description: 'TransMeet meeting page agent (LangGraph)',
      // -c agentImageUri=<이미 배포된 이미지> 로 Runtime 을 고정할 수 있다. 다른 세션이 배포한 Runtime 을
      // 이 체크아웃의 agent/ 로 되돌리지 않고 인프라만 바꿀 때 쓴다. 지정하지 않으면 agent/ 를 빌드한다.
      agentRuntimeArtifact: {
        containerConfiguration: { containerUri: this.node.tryGetContext('agentImageUri') || agentImage.imageUri },
      },
      networkConfiguration: { networkMode: 'PUBLIC' },
      protocolConfiguration: 'HTTP',
      roleArn: runtimeRole.roleArn,
      // 생성은 10~20분. 스트리밍 응답 상한(60분) 안에서 세션은 1시간까지만 산다.
      lifecycleConfiguration: { idleRuntimeSessionTimeout: 600, maxLifetime: 3600 },
      environmentVariables: {
        REGION,
        PAGES_BUCKET: pagesBucket.bucketName,
        PAGES_PUBLIC_BASE_URL: `https://${APP_DOMAIN}/p`,
        MEETINGS_TABLE: meetingsTable.tableName,
        PAGES_TABLE: pagesTable.tableName,
        WEB_SEARCH_GATEWAY_URL: webSearchGateway.getAtt('GatewayUrl').toString(),
        PAGE_MAX_BYTES: '1500000',
        GRAPH_BUDGET_S: '2400',
      },
    });
    runtime.addDependency(webSearchTarget);
    runtime.node.addDependency(runtimeRole);
    const runtimeArn = runtime.attrAgentRuntimeArn;
    // 로그 그룹은 Runtime 이 만든다. 보존 기간만 맞춘다.
    new logs.LogRetention(this, 'MeetingPageRuntimeLogRetention', {
      logGroupName: `/aws/bedrock-agentcore/runtimes/${runtime.attrAgentRuntimeId}-DEFAULT`,
      retention: LOG_RETENTION,
    });

    // ─── Task role: invoke the agent runtime + unpublish pages ────────────────

    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime'],
        resources: [runtimeArn, `${runtimeArn}/*`],
      })
    );
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeGateway'],
        resources: [webSearchGatewayArn],
      })
    );
    pagesBucket.grantDelete(wsTaskRole);
    // 녹음 구간 업로드·합치기·서명 URL, 종료 메일 발송
    audioBucket.grantReadWrite(wsTaskRole);
    wsTaskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ses:SendEmail', 'ses:GetEmailIdentity'],
        resources: [`arn:aws:ses:${REGION}:${this.account}:identity/*`],
      })
    );

    // ─── ECS Task Definition ────────────────────────────────────────────────────

    const taskDef = new ecs.FargateTaskDefinition(this, 'WsTaskDef', {
      cpu: 512,
      memoryLimitMiB: 1024,
      taskRole: wsTaskRole,
    });

    taskDef.addContainer('ws-backend', {
      image: ecs.ContainerImage.fromEcrRepository(ecrRepo, wsImageTag),
      portMappings: [{ containerPort: 8000 }],
      environment: {
        REGION,
        MEETINGS_TABLE,
        PAGES_TABLE,
        SUMMARY_SNAPSHOTS_TABLE,
        MESSAGES_TABLE,
        ARCHIVE_TABLE: archiveTable.tableName,
        WHISPER_ENDPOINT,
        WHISPER_STREAMING_ENDPOINT: whisperStreamingEndpoint,
        WHISPER_STREAMING_REGION: whisperStreamingRegion,
        WHISPER_STREAMING_ENABLED: String(whisperStreamingEnabled),
        WHISPER_STREAMING_CHUNK_MS: process.env.WHISPER_STREAMING_CHUNK_MS || '1000',
        QWEN_ASR_ENDPOINT: qwenAsrEndpoint,
        QWEN_STREAMING_ENDPOINT: qwenStreamingEndpoint,
        QWEN_STREAMING_REGION: qwenStreamingRegion,
        QWEN_STREAMING_ENABLED: String(qwenStreamingEnabled),
        QWEN_STREAMING_CHUNK_MS: process.env.QWEN_STREAMING_CHUNK_MS || '1000',
        NEMOTRON_ASR_ENDPOINT: nemotronAsrEndpoint,
        NEMOTRON_STREAMING_ENDPOINT: nemotronStreamingEndpoint,
        NEMOTRON_STREAMING_ENABLED: String(nemotronStreamingEnabled),
        NEMOTRON_STREAMING_CHUNK_MS: process.env.NEMOTRON_STREAMING_CHUNK_MS || '560',
        QWEN_ASR_INFERENCE_COMPONENT: qwenAsrComponent,
        NEMOTRON_ASR_INFERENCE_COMPONENT: nemotronAsrComponent,
        QWEN_ASR_REGION: qwenAsrRegion,
        NEMOTRON_ASR_REGION: nemotronAsrRegion,
        NEMOTRON_STREAMING_REGION: nemotronStreamingRegion,
        STT_IDLE_SECONDS: process.env.STT_IDLE_SECONDS || '0',
        BEDROCK_MODEL_ID,
        TRANSLATION_MODEL_ID,
        PAGE_AGENT_RUNTIME_ARN: runtimeArn,
        PAGE_AGENT_MODEL_ID,
        PAGE_AGENT_FALLBACK_MODEL_ID,
        PAGES_BUCKET: pagesBucket.bucketName,
        PAGES_PUBLIC_BASE_URL: `https://${APP_DOMAIN}/p`,
        // 메모 답변의 웹 검색 (backend/app/lookup_tools.py)
        WEB_SEARCH_GATEWAY_URL: webSearchGateway.getAtt('GatewayUrl').toString(),
        // 녹음 구간·MP3 와 미팅 종료 메일 (backend/app/audio_store.py, mailer.py)
        NOTION_FUNCTION,
        AUDIO_BUCKET: audioBucket.bucketName,
        MAIL_FROM,
        APP_BASE_URL: `https://${APP_DOMAIN}`,
        // WebSocket 연결 시 ID 토큰 검증(발급자·audience)
        COGNITO_USER_POOL_ID: userPool.userPoolId,
        COGNITO_CLIENT_ID: userPoolClient.userPoolClientId,
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'transmeet-ws', logRetention: LOG_RETENTION }),
    });

    // ─── Security Groups ────────────────────────────────────────────────────────

    // 계정에 VPC Block Public Access(block-ingress)가 켜져 있다(2026-12-09, AWS 내부 보안 조치).
    // 이 모드에서는 IGW 를 지나는 트래픽이 양방향 모두 막힌다(NAT 경유 아웃바운드만 허용, allow-egress 예외는
    // block-bidirectional 모드에서만 의미가 있음). CloudFront VPC Origin 도 BPA 가 걸린 서브넷에는 생성되지 않는다.
    // 그래서 TransMeet 전용 서브넷을 만들어 그 서브넷에만 allow-bidirectional 예외를 건다 — 기본 VPC 의
    // 공용 서브넷(다른 프로젝트와 공유)은 건드리지 않는다.
    //  - ALB: internal, IGW 경로 없는 private 서브넷 → 예외가 있어도 인터넷에서 닿지 않는다. CloudFront 만 VPC Origin 으로 붙는다.
    //  - 태스크: IGW 경로 있는 public 서브넷 + 공인 IP(Bedrock·Transcribe·ECR 아웃바운드, NAT 불필요).
    //    인바운드는 taskSg 가 ALB SG 의 8000 만 허용하므로 인터넷에서 직접 들어올 수 없다.
    // us-east-1e(use1-az3)는 VPC Origin 미지원이라 뺀다.
    const wsAzs = ['us-east-1a', 'us-east-1b', 'us-east-1c'];
    const defaultVpcIgwId = 'igw-0f9a3fb2f47022261'; // 기본 VPC 의 IGW (Vpc.fromLookup 은 IGW ID 를 주지 않는다)
    const albPrivateSubnets = wsAzs.map(
      (az, i) =>
        new ec2.PrivateSubnet(this, `WsAlbPrivateSubnet${i + 1}`, {
          vpcId: vpc.vpcId,
          availabilityZone: az,
          cidrBlock: `172.31.${96 + i}.0/24`,
        })
    );
    const taskDefaultRoutes: ec2.CfnRoute[] = [];
    const taskPublicSubnets = wsAzs.map((az, i) => {
      const subnet = new ec2.PublicSubnet(this, `WsTaskPublicSubnet${i + 1}`, {
        vpcId: vpc.vpcId,
        availabilityZone: az,
        cidrBlock: `172.31.${99 + i}.0/24`,
      });
      const route = new ec2.CfnRoute(this, `WsTaskPublicSubnet${i + 1}DefaultRoute`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: '0.0.0.0/0',
        gatewayId: defaultVpcIgwId,
      });
      taskDefaultRoutes.push(route);
      return subnet;
    });
    const bpaExclusion = (subnet: ec2.ISubnet, id: string) =>
      new ec2.CfnVPCBlockPublicAccessExclusion(this, id, {
        subnetId: subnet.subnetId,
        internetGatewayExclusionMode: 'allow-bidirectional',
      });
    const albBpaExclusions = albPrivateSubnets.map((sn, i) => bpaExclusion(sn, `WsAlbSubnetBpaExclusion${i + 1}`));
    const taskBpaExclusions = taskPublicSubnets.map((sn, i) => bpaExclusion(sn, `WsTaskSubnetBpaExclusion${i + 1}`));

    // CloudFront origin-facing 관리형 프리픽스 목록만 허용한다 (VPC Origin 트래픽 포함).
    const cloudfrontOriginFacing = ec2.PrefixList.fromLookup(this, 'CloudFrontOriginFacing', {
      prefixListName: 'com.amazonaws.global.cloudfront.origin-facing',
    });
    const albSg = new ec2.SecurityGroup(this, 'AlbSg', { vpc });
    albSg.addIngressRule(
      ec2.Peer.prefixList(cloudfrontOriginFacing.prefixListId),
      ec2.Port.tcp(80),
      'CloudFront origin-facing (VPC Origin)'
    );

    const taskSg = new ec2.SecurityGroup(this, 'WsTaskSg', { vpc });
    taskSg.addIngressRule(albSg, ec2.Port.tcp(8000));

    // ─── ALB + Target Group + Listener ─────────────────────────────────────────

    const alb = new elbv2.ApplicationLoadBalancer(this, 'WsAlb', {
      vpc,
      internetFacing: false,
      vpcSubnets: { subnets: albPrivateSubnets },
      securityGroup: albSg,
    });
    // VPC Origin 은 ALB 를 참조하므로, ALB 가 예외 뒤에 만들어지면 VPC Origin 도 예외가 걸린 서브넷에 생성된다.
    albBpaExclusions.forEach((ex) => alb.node.addDependency(ex));

    // 타깃 그룹은 ALB 하나에만 붙는다. ALB 를 internal 로 교체할 때 새 리스너가 옛 ALB 에 붙은 TG 를 못 쓰므로
    // (ServiceLimitExceeded) ID 를 바꿔 TG 도 새로 만든다 — 옛 ALB·리스너·TG 는 정리 단계에서 함께 지워진다.
    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'WsTgInternal', {
      vpc,
      port: 8000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      healthCheck: {
        path: '/health',
        interval: cdk.Duration.seconds(30),
      },
    });

    // open: false — 기본값(true)은 ALB SG 에 0.0.0.0/0 규칙을 덧붙인다. CloudFront 프리픽스 목록만 둔다.
    alb.addListener('WsListener', { port: 80, open: false }).addTargetGroups(
      'WsTgAttach',
      { targetGroups: [targetGroup] }
    );

    // ─── Fargate Service ────────────────────────────────────────────────────────

    const service = new ecs.FargateService(this, 'WsService', {
      cluster,
      taskDefinition: taskDef,
      desiredCount: 1,
      securityGroups: [taskSg],
      // BPA 예외가 걸린 전용 public 서브넷 + 공인 IP. IP 타깃은 ALB 가 켜진 AZ 에 있어야 트래픽을 받으므로 AZ 를 맞춘다.
      assignPublicIp: true,
      vpcSubnets: { subnets: taskPublicSubnets },
    });
    // 예외가 먼저 있어야 새 태스크가 ECR 에서 이미지를 받는다.
    taskBpaExclusions.forEach((ex) => service.node.addDependency(ex));
    // 기본 경로(IGW)도 먼저 있어야 한다 — 서비스는 서브넷만 참조하므로 경로 의존을 따로 건다.
    taskDefaultRoutes.forEach((r) => service.node.addDependency(r));

    service.attachToApplicationTargetGroup(targetGroup);

    // ─── CloudFront /ws behavior → ALB ─────────────────────────────────────────

    const albOrigin = origins.VpcOrigin.withApplicationLoadBalancer(alb, {
      httpPort: 80,
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
    });

    distribution.addBehavior('/ws', albOrigin, {
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy:
        cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
    });

    // ─── CloudFront /p/* behavior → meeting pages bucket ───────────────────────
    // 공유 해제가 즉시 반영되도록 엣지 캐시를 끈다 (페이지는 작고 조회는 드물다).
    // 페이지는 앱과 같은 오리진에서 서빙되므로 CSP sandbox 로 고유 오리진에 격리하고
    // 스크립트·외부 리소스 로드를 모두 막는다 (검증기를 우회한 HTML 에 대한 2차 방어선).
    // CORS: 앱이 다른 오리진(CloudFront 기본 도메인, 로컬 dev 서버)에서 열렸을 때도 페이지 HTML 을
    // fetch 해 마크다운으로 바꿀 수 있게 한다. 페이지는 링크를 아는 사람은 누구나 읽는 공개 자원이고
    // GET/HEAD 만 허용되므로 모든 오리진에 열어도 새로 노출되는 것은 없다.
    const pagesHeadersPolicy = new cloudfront.ResponseHeadersPolicy(this, 'MeetingPagesHeadersPolicy', {
      comment: 'TransMeet meeting pages: sandboxed, no scripts or external loads, CORS read-only',
      customHeadersBehavior: {
        customHeaders: [{ header: 'Cache-Control', value: 'private, no-store', override: true }],
      },
      corsBehavior: {
        accessControlAllowOrigins: ['*'],
        accessControlAllowMethods: ['GET', 'HEAD'],
        accessControlAllowHeaders: ['*'],
        accessControlAllowCredentials: false,
        accessControlMaxAge: cdk.Duration.hours(1),
        originOverride: true,
      },
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy:
            "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'",
          override: true,
        },
        contentTypeOptions: { override: true },
      },
    });
    distribution.addBehavior(
      '/p/*',
      new origins.S3Origin(pagesBucket, { originAccessIdentity: oai }),
      {
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        responseHeadersPolicy: pagesHeadersPolicy,
      }
    );

    // ─── Outputs ────────────────────────────────────────────────────────────────

    new cdk.CfnOutput(this, 'WsBackendEcrUri', {
      value: ecrRepo.repositoryUri,
      description: 'ECR repository URI for the WebSocket backend image',
    });

    new cdk.CfnOutput(this, 'WsAlbDns', {
      value: alb.loadBalancerDnsName,
      description: 'Internal ALB DNS name (CloudFront /ws VPC origin, not reachable from the internet)',
    });

    new cdk.CfnOutput(this, 'WsEndpoint', {
      value: `wss://${distribution.distributionDomainName}/ws`,
      description: 'WebSocket endpoint via CloudFront',
    });

    new cdk.CfnOutput(this, 'RestEndpoint', {
      value: restApi.url,
      exportName: 'TransmeetRestEndpoint',
      description: 'REST API endpoint (https://)',
    });

    new cdk.CfnOutput(this, 'PagesTableName', { value: pagesTable.tableName });
    new cdk.CfnOutput(this, 'FrontendBucketName', {
      value: frontendBucket.bucketName,
      exportName: 'TransmeetFrontendBucket',
      description: 'S3 bucket for frontend deployment',
    });

    new cdk.CfnOutput(this, 'CloudFrontUrl', {
      value: `https://${distribution.distributionDomainName}`,
      exportName: 'TransmeetCloudFrontUrl',
      description: 'CloudFront distribution URL',
    });

    new cdk.CfnOutput(this, 'CloudFrontDistributionId', {
      value: distribution.distributionId,
      exportName: 'TransmeetCloudFrontDistributionId',
      description: 'CloudFront distribution ID (for cache invalidation)',
    });

    new cdk.CfnOutput(this, 'CustomDomainUrl', {
      value: `https://${APP_DOMAIN}`,
      exportName: 'TransmeetCustomDomainUrl',
      description: 'Custom domain URL',
    });

    new cdk.CfnOutput(this, 'MeetingsTableName', {
      value: meetingsTable.tableName,
      exportName: 'TransmeetMeetingsTable',
      description: 'DynamoDB meetings table name',
    });

    new cdk.CfnOutput(this, 'UserPoolId', {
      value: userPool.userPoolId,
      exportName: 'TransmeetUserPoolId',
      description: 'Cognito User Pool ID',
    });

    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: userPoolClient.userPoolClientId,
      exportName: 'TransmeetUserPoolClientId',
      description: 'Cognito User Pool Client ID',
    });

    new cdk.CfnOutput(this, 'MeetingPageRuntimeArn', {
      value: runtimeArn,
      exportName: 'TransmeetMeetingPageRuntimeArn',
      description: 'AgentCore Runtime ARN for meeting page generation (LangGraph agent)',
    });

    new cdk.CfnOutput(this, 'AudioBucketName', {
      value: audioBucket.bucketName,
      description: 'S3 bucket holding meeting recordings',
    });

    new cdk.CfnOutput(this, 'PagesBucketName', {
      value: pagesBucket.bucketName,
      exportName: 'TransmeetPagesBucket',
      description: 'S3 bucket holding published meeting pages',
    });

    new cdk.CfnOutput(this, 'WebSearchGatewayArn', {
      value: webSearchGatewayArn,
      description: 'AgentCore Gateway ARN (Web Search connector)',
    });
  }
}
