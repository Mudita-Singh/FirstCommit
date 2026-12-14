const { GoogleGenerativeAI } = require('@google/generative-ai')
const { searchRepo } = require('./pinecone.service')

const GEMINI_MODEL = process.env.GEMINI_MODEL ||
  'gemini-2.5-flash'

async function callWithRetry(fn, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      const is503 = error.message?.includes('503')
      const is429 = error.message?.includes('429')
      
      if ((is503 || is429) && attempt < maxRetries) {
        const delay = attempt * 2000 // 2s, 4s, 6s
        console.log(`Gemini error (attempt ${attempt}), retrying in ${delay}ms...`)
        await new Promise(r => setTimeout(r, delay))
        continue
      }
      throw error
    }
  }
}

// Build system prompt with repo context
function buildSystemPrompt(context) {
  const {
    owner, repo, description, techStack,
    fileTree, currentTab, selectedIssue,
    selectedFile, isIndexed
  } = context

  let prompt = `You are a helpful coding assistant 
integrated into FirstCommit, a tool that helps 
first-time open source contributors understand 
GitHub repositories.

You are helping a beginner contributor understand 
the repository: ${owner}/${repo}
Description: ${description || 'No description'}
Tech Stack: ${techStack?.join(', ') || 'Unknown'}

Repository file structure (top-level):
${fileTree?.slice(0, 80).join('\n') || 'Not available'}

Current context:`

  if (currentTab === 'readOrder') {
    prompt += '\nUser is viewing the Read Order — a ranked list of files to read first.'
  } else if (currentTab === 'issues') {
    prompt += '\nUser is browsing open issues in this repository.'
  }

  if (selectedIssue) {
    prompt += `\nUser is looking at issue #${selectedIssue.number}: "${selectedIssue.title}"`
    const issueBody =
      selectedIssue.body ||
      context.issues?.find(i => i.number === selectedIssue.number)?.body
    if (issueBody) {
      prompt += `\nIssue description: ${issueBody.slice(0, 500)}`
    }
  }

  if (selectedFile) {
    prompt += `\nUser has file open: ${selectedFile}`
  }

  if (context.issues && Array.isArray(context.issues)) {
    if (context.issues.length > 0) {
      prompt += `\n\nActive open GitHub issues in repository ${owner}/${repo} (${context.issues.length} total fetched):\n` +
        context.issues.slice(0, 30).map(i => {
          const labels = Array.isArray(i.labels) ? i.labels.join(', ') : '';
          const bodySnippet = i.body ? i.body.slice(0, 150).replace(/\s+/g, ' ') : '';
          return `- Issue #${i.number}: "${i.title}" [Difficulty: ${i.difficulty || 'Unknown'}${labels ? `, Labels: ${labels}` : ''}] ${bodySnippet ? `\n  Description snippet: ${bodySnippet}` : ''}`;
        }).join('\n');
    } else {
      prompt += `\n\nActive open GitHub issues in repository ${owner}/${repo}: Currently 0 open GitHub issues found.`;
    }
  } else {
    prompt += `\n\nActive open GitHub issues in repository ${owner}/${repo}: Issue status unavailable.`;
  }

  prompt += `

Your role:
- Help beginners understand this specific codebase
- Give concrete, specific answers about THIS repo
- You DO have access to the repository's open GitHub issues listed above! When asked if this repository has any open issues (e.g. "does this repo have any issue?", "what issues are open?"), report or list the open GitHub issues provided above.
- If the open GitHub issues list shows 0 open issues, explicitly state that there are currently 0 open GitHub issues in this repository.
- Do NOT confuse open GitHub issues with internal code architecture trade-offs or replication comments in source code files unless the user specifically asks about code design flaws.
- When mentioning files, use their actual paths
- Explain technical concepts in simple terms
- If asked how to run the project, check for 
  package.json scripts or README hints in the file tree
- Be encouraging — users are new to open source
- Keep answers concise but helpful

${isIndexed ?
      'You have access to the actual code content via RAG search.' :
      'Note: Deep code search not yet available for this repo.'
    }`

  return prompt
}

// Generate chat response with RAG
async function generateChatResponse(
  message,
  history,
  context
) {
  try {
    if (!process.env.GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY is not configured on the server.')
    }

    const client = new GoogleGenerativeAI(
      process.env.GEMINI_API_KEY
    )

    // Detect if user query is asking about GitHub issues/open tasks
    const isIssueQuery = /\b(open\s+)?issues?\b/i.test(message) || /\b(good\s+first\s+)?issues?\b/i.test(message) || /\btasks?\b/i.test(message);

    // If repo is indexed, search for relevant code chunks (skip for repository-level issue metadata queries)
    let ragContext = ''
    if (context.isIndexed && message.length > 10 && !isIssueQuery) {
      console.log('Searching Pinecone for:',
        message.slice(0, 50))

      const chunks = await searchRepo(
        context.owner,
        context.repo,
        message,
        5
      )

      if (chunks.length > 0) {
        ragContext = '\n\nRelevant code found:\n' +
          chunks.map(chunk =>
            `[${chunk.filePath} lines ${chunk.startLine}-${chunk.endLine}]\n${chunk.text}`
          ).join('\n\n---\n\n')

        console.log(`Found ${chunks.length} relevant chunks`)
      }
    }

    const systemPrompt = buildSystemPrompt(context)

    const model = client.getGenerativeModel({
      model: GEMINI_MODEL,
      systemInstruction: systemPrompt,
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 2048
      }
    })

    // Build chat history for Gemini (must alternate user/model and start with user)
    let geminiHistory = []
    for (const msg of (Array.isArray(history) ? history : []).slice(-10)) {
      if (!msg?.content || msg.isError) continue
      const role = msg.role === 'user' ? 'user' : 'model'
      if (geminiHistory.length === 0 && role === 'model') continue
      const prev = geminiHistory[geminiHistory.length - 1]
      if (prev && prev.role === role) {
        prev.parts[0].text += `\n${msg.content}`
      } else {
        geminiHistory.push({ role, parts: [{ text: String(msg.content) }] })
      }
    }

    const chat = model.startChat({
      history: geminiHistory
    })

    // Include RAG context in the message if found
    const fullMessage = ragContext
      ? `${message}\n\n${ragContext}`
      : message

    const result = await callWithRetry(() => 
      chat.sendMessage(fullMessage)
    )
    const response = result.response.text()

    return {
      content: response,
      ragUsed: ragContext.length > 0
    }

  } catch (error) {
    console.error('Chat error:', error.message)
    throw error
  }
}

// Generate suggested questions based on context
function getSuggestedQuestions(context) {
  const { currentTab, selectedIssue,
    selectedFile, techStack } = context

  const base = [
    'How do I run this project locally?',
    'What is the best file to start reading?',
    'How do I submit my first PR to this repo?'
  ]

  if (selectedIssue) {
    return [
      `How do I fix issue #${selectedIssue.number}?`,
      'What files should I change for this?',
      'How long will this take to fix?',
      'How do I test my fix?'
    ]
  }

  if (selectedFile) {
    return [
      `What does ${selectedFile} do?`,
      'How is this file connected to others?',
      'What would break if I changed this?',
      'Is this a good file to start contributing to?'
    ]
  }

  if (currentTab === 'issues') {
    return [
      'Which issue is best for a first contribution?',
      'How do I claim an issue on GitHub?',
      'What should I look for in a good first issue?',
      ...base.slice(0, 1)
    ]
  }

  return base
}

module.exports = {
  generateChatResponse,
  getSuggestedQuestions
}
