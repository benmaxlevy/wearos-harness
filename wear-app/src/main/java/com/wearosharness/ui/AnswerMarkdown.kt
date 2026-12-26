package com.wearosharness.ui

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import org.commonmark.node.*
import org.commonmark.parser.Parser

private val markdownParser = Parser.builder().build()

fun answerMarkdown(source: String): AnnotatedString {
    val output = AnnotatedString.Builder()
    output.renderChildren(markdownParser.parse(source))
    return output.toAnnotatedString()
}

private fun AnnotatedString.Builder.renderChildren(parent: Node) {
    var child = parent.firstChild
    var number = (parent as? OrderedList)?.markerStartNumber ?: 1
    while (child != null) {
        if (child is Block && child.previous != null) append('\n')
        when (child) {
            is Text -> append(child.literal)
            is SoftLineBreak, is HardLineBreak -> append('\n')
            is ThematicBreak -> append("———")
            is HtmlInline -> append(child.literal)
            is HtmlBlock -> append(child.literal.trimEnd('\n'))
            is Code -> withStyle(codeStyle) { append(child.literal) }
            is FencedCodeBlock -> withStyle(codeStyle) { append(child.literal.trimEnd('\n')) }
            is IndentedCodeBlock -> withStyle(codeStyle) { append(child.literal.trimEnd('\n')) }
            is ListItem -> {
                append(if (parent is OrderedList) "${number++}. " else "• ")
                renderChildren(child)
            }
            is BlockQuote -> {
                append("│ ")
                renderChildren(child)
            }
            is Heading, is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                renderChildren(child)
            }
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                renderChildren(child)
            }
            is Link -> withStyle(SpanStyle(textDecoration = TextDecoration.Underline)) {
                renderChildren(child)
            }
            else -> renderChildren(child)
        }
        child = child.next
    }
}

private val codeStyle = SpanStyle(fontFamily = FontFamily.Monospace)
