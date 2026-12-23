describe('dom matchers', () => {
  it('applies jest-dom matchers to elements', () => {
    const button = document.createElement('button')
    button.disabled = true
    button.textContent = 'Save'
    document.body.appendChild(button)
    expect(button).toBeInTheDocument()
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent('Save')
    document.body.removeChild(button)
  })
})
