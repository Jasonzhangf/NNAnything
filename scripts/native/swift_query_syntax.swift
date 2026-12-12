import Foundation
import SwiftParser
import SwiftSyntax

struct Span: Encodable {
    let startByte: Int
    let endByte: Int

    init(_ syntax: some SyntaxProtocol) {
        startByte = syntax.positionAfterSkippingLeadingTrivia.utf8Offset
        endByte = syntax.endPositionBeforeTrailingTrivia.utf8Offset
    }
}

struct Token: Encodable {
    let name: String
    let spelling: String
    let span: Span

    init(_ syntax: TokenSyntax) {
        spelling = syntax.text
        name = spelling.hasPrefix("`") && spelling.hasSuffix("`") && spelling.count > 1
            ? String(spelling.dropFirst().dropLast()) : spelling
        span = Span(syntax)
    }
}

struct Call: Encodable {
    let callee: Token?
    let expression: Span
    let labels: [String]
}

struct Event: Encodable {
    let token: Token
    let expression: Span
    let role: String
}

struct Function: Encodable {
    let token: Token
    let declaration: Span
    let body: Span
    let labels: [String]
    let calls: [Call]
    let openCallCoverage: Bool
    let events: [Event]
    let valueBarriers: [Int]
}

final class CallObserver: SyntaxAnyVisitor {
    static let nestedScopes: Set<SyntaxKind> = [
        .closureExpr, .functionDecl, .accessorDecl, .initializerDecl, .deinitializerDecl, .subscriptDecl,
        .actorDecl, .classDecl, .enumDecl, .extensionDecl, .protocolDecl, .structDecl,
    ]
    var calls: [Call] = []
    var openCoverage = false

    init() { super.init(viewMode: .sourceAccurate) }

    override func visitAny(_ node: Syntax) -> SyntaxVisitorContinueKind {
        if Self.nestedScopes.contains(node.kind) {
            openCoverage = true
            return .skipChildren
        }
        guard let call = node.as(FunctionCallExprSyntax.self) else { return .visitChildren }
        let callee = call.calledExpression.as(DeclReferenceExprSyntax.self).map { Token($0.baseName) }
        calls.append(Call(callee: callee, expression: Span(call), labels: call.arguments.map { $0.label?.text ?? "_" }))
        if callee == nil || call.trailingClosure != nil || !call.additionalTrailingClosures.isEmpty {
            openCoverage = true
        }
        return .visitChildren
    }
}

func simpleRead(_ expression: ExprSyntax) -> (valid: Bool, name: Token?) {
    if expression.is(IntegerLiteralExprSyntax.self) { return (true, nil) }
    if let reference = expression.as(DeclReferenceExprSyntax.self), reference.argumentNames == nil {
        return (true, Token(reference.baseName))
    }
    return (false, nil)
}

func valueEvents(_ body: CodeBlockSyntax) -> ([Event], [Int]) {
    var events: [Event] = []
    var barriers: [Int] = []
    func observeRead(_ expression: ExprSyntax) -> Bool {
        let read = simpleRead(expression)
        if let name = read.name {
            events.append(Event(token: name, expression: Span(expression), role: "read"))
        }
        return read.valid
    }
    for statement in body.statements {
        let offset = statement.positionAfterSkippingLeadingTrivia.utf8Offset
        if let declaration = statement.item.as(VariableDeclSyntax.self), declaration.attributes.isEmpty,
           declaration.modifiers.isEmpty, declaration.bindings.count == 1,
           let binding = declaration.bindings.first,
           binding.accessorBlock == nil, let pattern = binding.pattern.as(IdentifierPatternSyntax.self),
           let expression = binding.initializer?.value, observeRead(expression) {
            events.append(Event(token: Token(pattern.identifier), expression: Span(expression), role: "initialize"))
        } else if let sequence = statement.item.as(SequenceExprSyntax.self),
                  sequence.elements.count == 3 {
            let parts = Array(sequence.elements)
            if let lhs = parts[0].as(DeclReferenceExprSyntax.self), lhs.argumentNames == nil,
               parts[1].is(AssignmentExprSyntax.self), observeRead(parts[2]) {
                events.append(Event(token: Token(lhs.baseName), expression: Span(parts[2]), role: "assign"))
            } else {
                barriers.append(offset)
            }
        } else if let returned = statement.item.as(ReturnStmtSyntax.self) {
            if let expression = returned.expression, !observeRead(expression) { barriers.append(offset) }
            barriers.append(returned.endPositionBeforeTrailingTrivia.utf8Offset)
        } else {
            barriers.append(offset)
        }
    }
    return (events, barriers)
}

struct Observation: Encodable {
    let functions: [Function]
    let barriers: [String]
}

func observe(_ tree: SourceFileSyntax) -> Observation {
    if tree.hasError { return Observation(functions: [], barriers: ["SWIFT_SYNTAX_INVALID"]) }
    let unsafeToken = tree.tokens(viewMode: .sourceAccurate).first {
        $0.text == "@" || $0.text.hasPrefix("#") || $0.text == "import" || $0.text == "macro"
    }
    if unsafeToken != nil { return Observation(functions: [], barriers: ["SWIFT_EXTERNAL_OR_MACRO_SCOPE"]) }
    var functions: [Function] = []
    var barriers: [String] = []
    for statement in tree.statements {
        guard let declaration = statement.item.as(FunctionDeclSyntax.self),
              declaration.genericParameterClause == nil, declaration.genericWhereClause == nil,
              declaration.signature.effectSpecifiers == nil,
              let body = declaration.body else {
            barriers.append("SWIFT_TOP_LEVEL_SHAPE_UNSUPPORTED")
            continue
        }
        let callObserver = CallObserver()
        callObserver.walk(body)
        let hasDefaultArgument = declaration.signature.parameterClause.parameters.contains { $0.defaultValue != nil }
        let (events, valueBarriers) = valueEvents(body)
        functions.append(Function(token: Token(declaration.name), declaration: Span(declaration), body: Span(body),
                                  labels: declaration.signature.parameterClause.parameters.map { $0.firstName.text },
                                  calls: callObserver.calls, openCallCoverage: callObserver.openCoverage || hasDefaultArgument,
                                  events: events, valueBarriers: valueBarriers))
    }
    return Observation(functions: functions, barriers: Array(Set(barriers)).sorted())
}

let bytes = FileHandle.standardInput.readDataToEndOfFile()
guard let source = String(data: bytes, encoding: .utf8) else { exit(2) }
let result = observe(Parser.parse(source: source))
let encoded = try JSONEncoder().encode(result)
FileHandle.standardOutput.write(encoded)
